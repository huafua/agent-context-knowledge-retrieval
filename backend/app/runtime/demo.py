import asyncio
import argparse
import json
import tempfile
from dataclasses import asdict
from pathlib import Path

from .contracts import RunRequest
from .manager import RuntimeManager


async def main(docker_image: str | None = None) -> None:
    with tempfile.TemporaryDirectory(prefix="superagent-runtime-demo-") as directory:
        manager = RuntimeManager(Path(directory), docker_image=docker_image)
        try:
            handle = manager.submit(
                RunRequest(
                    "分析會員提醒規則",
                    Path(directory),
                    timeout=120,
                    environment="docker" if docker_image else "local",
                )
            )
            print(f"run_id={handle.run_id}", flush=True)
            async for event in handle.events():
                print(json.dumps(asdict(event), ensure_ascii=False, default=str), flush=True)
            result = await handle.wait()
            print(f"status={result.status}", flush=True)
            if result.status != "succeeded":
                raise RuntimeError(f"demo failed: {result.error or result.status}")
        finally:
            unconfirmed = await manager.close()
            if unconfirmed:
                raise RuntimeError(f"unconfirmed resources: {unconfirmed}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--docker-image", help="explicitly enable Docker using this prebuilt Mock image")
    args = parser.parse_args()
    asyncio.run(main(args.docker_image))
