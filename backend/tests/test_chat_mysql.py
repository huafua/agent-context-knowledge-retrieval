import asyncio
import os
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from sqlalchemy import create_engine, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.chat.repository import ChatOccupied, ChatRepository
from app.chat.service import ChatService
from app.core.settings import Settings
from app.core.settings import settings
from app.db.models import ChatMessage, ChatRun
from app.runtime.contracts import RunEvent, RunResult


@unittest.skipUnless(os.environ.get("SUPERAGENT_CHAT_MYSQL_TEST") == "1", "isolated MySQL test is opt-in")
class ChatMySqlTests(unittest.TestCase):
    def test_concurrent_submissions_reserve_only_one_exchange(self):
        if settings.db_name != "chat_test" or settings.db_host != "127.0.0.1":
            self.fail("MySQL test requires the isolated chat_test database on loopback")
        engine = create_engine(settings.database_url, connect_args=settings.database_connect_args)
        try:
            with tempfile.TemporaryDirectory(prefix="chat-mysql-test-") as directory:
                repository = ChatRepository(engine, Path(directory), "test-user", "test-agent")
                session_id = repository.create_session()["session_id"]
                barrier = threading.Barrier(2)

                def submit():
                    barrier.wait(timeout=10)
                    try:
                        return repository.begin_run(session_id, "hello", {"adapter": "mock"})
                    except ChatOccupied:
                        return None

                with ThreadPoolExecutor(max_workers=2) as executor:
                    results = list(executor.map(lambda _: submit(), range(2)))
                self.assertEqual(sum(result is not None for result in results), 1)
                with Session(engine) as db:
                    self.assertEqual(db.scalar(
                        select(func.count()).select_from(ChatRun).where(ChatRun.session_id == session_id)
                    ), 1)
                    self.assertEqual(db.scalar(
                        select(func.count()).select_from(ChatMessage).where(ChatMessage.session_id == session_id)
                    ), 2)
                other_session = repository.create_session()["session_id"]
                accepted = next(result for result in results if result is not None)
                with Session(engine) as db:
                    db.add(ChatMessage(
                        id=str(uuid4()), session_id=other_session, run_id=accepted.run_id,
                        role="user", content="wrong session", truncated=False,
                        created_at=datetime.now(timezone.utc).replace(tzinfo=None),
                    ))
                    with self.assertRaises(IntegrityError):
                        db.commit()
                    db.rollback()
        finally:
            engine.dispose()

    def test_chat_submissions_share_session_lock_but_other_sessions_can_run(self):
        if settings.db_name != "chat_test" or settings.db_host != "127.0.0.1":
            self.fail("MySQL test requires the isolated chat_test database on loopback")
        engine = create_engine(settings.database_url, connect_args=settings.database_connect_args)
        try:
            with tempfile.TemporaryDirectory(prefix="chat-mysql-service-") as directory:
                root = Path(directory)
                repository = ChatRepository(engine, root, "test-user", "test-agent")
                first = repository.create_session()["session_id"]
                second = repository.create_session()["session_id"]

                async def scenario():
                    release = asyncio.Event()

                    class Handle:
                        def __init__(self, number):
                            self.run_id = f"runtime-private-{number}"
                            self.resource_id = f"resource-private-{number}"

                        def cancel(self):
                            release.set()

                        def result_nowait(self):
                            return None

                        async def events(self):
                            yield RunEvent(self.run_id, 1, "started", datetime.now(timezone.utc), {})
                            await release.wait()
                            yield RunEvent(self.run_id, 2, "finished", datetime.now(timezone.utc), {})

                        async def wait(self):
                            now = datetime.now(timezone.utc)
                            return RunResult(
                                self.run_id, "succeeded", now, now, 0,
                                text="done", session_id="mock-session",
                            )

                    class Manager:
                        def __init__(self):
                            self.root = root
                            self.requests = []

                        def submit(self, request):
                            self.requests.append(request)
                            return Handle(len(self.requests))

                    manager = Manager()
                    service = ChatService(repository, manager, Settings(_env_file=None))
                    results = await asyncio.gather(
                        service.send(first, "one", "request"),
                        service.send(first, "two", "request"),
                        return_exceptions=True,
                    )
                    self.assertEqual(sum(isinstance(item, ChatOccupied) for item in results), 1)
                    channels = [item for item in results if not isinstance(item, Exception)]
                    self.assertEqual(len(channels), 1)
                    channels.append(await service.send(second, "other", "request"))
                    for _ in range(100):
                        if len(manager.requests) == 2:
                            break
                        await asyncio.sleep(0.05)
                    self.assertEqual(len(manager.requests), 2)
                    release.set()
                    await asyncio.gather(*[self._drain(channel) for channel in channels])
                    self.assertEqual(len(repository.messages(first)["messages"]), 2)
                    self.assertEqual(len(repository.messages(second)["messages"]), 2)
                    await service.close()

                asyncio.run(scenario())
        finally:
            engine.dispose()

    @staticmethod
    async def _drain(channel):
        return [chunk async for chunk in channel.stream()]
