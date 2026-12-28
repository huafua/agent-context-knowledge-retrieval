from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.chat.repository import ChatNotFound, ChatOccupied, ChatRepository
from app.db.base import Base
from app.db.models import ChatMessage, ChatRun, ChatSession
from app.runtime.contracts import RunResult


@pytest.fixture
def repository(tmp_path):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    return ChatRepository(engine, tmp_path, "local-user", "fixed-agent")


def test_begin_run_creates_one_atomic_exchange_and_reserves_session(repository):
    session_id = repository.create_session()["session_id"]
    accepted = repository.begin_run(session_id, "你好", {"adapter": "mock"})
    with pytest.raises(ChatOccupied):
        repository.begin_run(session_id, "another", {"adapter": "mock"})

    with Session(repository.engine) as db:
        chat = db.get(ChatSession, session_id)
        runs = db.scalars(select(ChatRun)).all()
        messages = db.scalars(select(ChatMessage).order_by(ChatMessage.created_at)).all()
        assert chat.current_run_id == accepted.run_id
        assert chat.title == "你好"
        assert len(runs) == 1
        assert [(message.role, message.content) for message in messages] == [
            ("user", "你好"), ("assistant", "")
        ]
        assert [message.id for message in messages] == [
            accepted.user_message_id, accepted.assistant_message_id
        ]


def test_invalid_message_and_other_owner_do_not_reserve_or_create_messages(repository, tmp_path):
    session_id = repository.create_session()["session_id"]
    with pytest.raises(ValueError):
        repository.begin_run(session_id, "  ", {})
    with pytest.raises(ValueError):
        repository.begin_run(session_id, "學" * 10923, {})
    other_owner = ChatRepository(repository.engine, tmp_path, "other-user", "fixed-agent")
    with pytest.raises(ChatNotFound):
        other_owner.begin_run(session_id, "hello", {})
    with Session(repository.engine) as db:
        assert db.get(ChatSession, session_id).current_run_id is None
        assert not db.scalars(select(ChatRun)).all()
        assert not db.scalars(select(ChatMessage)).all()


def test_message_byte_limit_accepts_exact_boundary(repository):
    session_id = repository.create_session()["session_id"]
    repository.begin_run(session_id, "x" * 32768, {})
    assert len(repository.messages(session_id)["messages"][0]["content"].encode("utf-8")) == 32768


def test_message_insert_failure_rolls_back_run_and_reservation(repository):
    session_id = repository.create_session()["session_id"]

    def fail_insert(mapper, connection, target):
        raise OperationalError("insert", {}, RuntimeError("simulated failure"))

    event.listen(ChatMessage, "before_insert", fail_insert)
    try:
        with pytest.raises(OperationalError):
            repository.begin_run(session_id, "hello", {})
    finally:
        event.remove(ChatMessage, "before_insert", fail_insert)
    with Session(repository.engine) as db:
        assert db.get(ChatSession, session_id).current_run_id is None
        assert not db.scalars(select(ChatRun)).all()
        assert not db.scalars(select(ChatMessage)).all()


def test_finished_run_persists_safe_history_and_real_resume_reference(repository):
    session_id = repository.create_session()["session_id"]
    accepted = repository.begin_run(session_id, "hello", {"adapter": "mock"})
    now = datetime.now(timezone.utc)
    result = RunResult(
        "private-runtime-id", "succeeded", now, now, 0,
        text="answer", session_id="private-cli-id",
        usage={"source": "mock_test_data", "input_tokens": 7, "output_tokens": 3},
    )
    repository.finish_run(accepted, result, "answer", False, "mock", "local-v1", None)
    assert repository.get_resume(session_id, "mock", "local-v1") == "private-cli-id"
    with pytest.raises(ChatOccupied):
        repository.get_resume(session_id, "mock", "different-environment")
    history = repository.messages(session_id)
    assert history["status"] == "idle"
    assert history["messages"][1]["content"] == "answer"
    assert history["messages"][1]["usage"]["source"] == "mock_test_data"
    assert history["messages"][1]["usage"]["cost"] is None
    assert "private-cli-id" not in repr(history)
    assert "private-runtime-id" not in repr(history)


@pytest.mark.parametrize(
    ("error", "expected_block"),
    [(None, "resume_unavailable"), ("cleanup_unconfirmed", "cleanup_unconfirmed")],
)
def test_started_run_without_safe_resume_or_cleanup_is_blocked(repository, error, expected_block):
    session_id = repository.create_session()["session_id"]
    accepted = repository.begin_run(session_id, "hello", {})
    now = datetime.now(timezone.utc)
    result = RunResult(
        "private-runtime-id", "failed", now, now, None, error=error,
    )
    repository.finish_run(accepted, result, "partial", False, "mock", "local-v1", None)
    history = repository.messages(session_id)
    assert history["status"] == "blocked"
    assert history["error"] == expected_block
    assert history["messages"][1]["content"] == "partial"
    with pytest.raises(ChatOccupied):
        repository.begin_run(session_id, "again", {})


@pytest.mark.parametrize("started", [False, True])
def test_restart_marks_pending_or_running_as_interrupted_and_keeps_session_blocked(repository, started):
    session_id = repository.create_session()["session_id"]
    accepted = repository.begin_run(session_id, "hello", {})
    if started:
        repository.attach_runtime(accepted.run_id, "private-runtime")
        repository.mark_started(accepted.run_id, "pid:12345")
    assert repository.recover_interrupted() == 1
    assert repository.recover_interrupted() == 0
    history = repository.messages(session_id)
    assert history["status"] == "blocked"
    assert history["error"] == "service_interrupted"
    assert history["messages"][-1]["status"] == "failed"
    assert history["messages"][-1]["error"] == "service_interrupted"
    assert "private-runtime" not in repr(history)
    assert "pid:12345" not in repr(history)
    with pytest.raises(ChatOccupied):
        repository.begin_run(session_id, "again", {})
