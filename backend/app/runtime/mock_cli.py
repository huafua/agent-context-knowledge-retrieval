"""Deterministic, offline CLI used only for runtime testing and demonstrations."""

import argparse
import json
import signal
import subprocess
import sys
import time


def emit(value: dict) -> None:
    print(json.dumps(value, ensure_ascii=False), flush=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--scenario",
        choices=("success", "failure", "slow", "resistant", "fragmented", "flood", "streams", "stderr_secret", "long", "unknown", "leader_exits"),
        default="success",
    )
    parser.add_argument("--resume")
    args = parser.parse_args()
    goal = sys.stdin.read()
    if not goal:
        return 2
    if args.resume and args.resume != "mock-session-test":
        print("Unknown mock session", file=sys.stderr, flush=True)
        return 3
    if args.scenario == "resistant":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if args.scenario == "fragmented":
        payload = (json.dumps({"type": "output", "text": "中文"}, ensure_ascii=False) + "\n").encode()
        for byte in payload:
            sys.stdout.buffer.write(bytes([byte]))
            sys.stdout.buffer.flush()
    else:
        emit({"type": "output", "text": "Mock CLI: 開始分析"})
    if args.scenario == "flood":
        for index in range(1200):
            emit({"type": "output", "text": f"{index}:" + "x" * 1000})
            print(f"{index}:" + "y" * 1000, file=sys.stderr, flush=True)
    if args.scenario == "streams":
        for index in range(5):
            emit({"type": "output", "text": f"stdout-{index}"})
            print(f"stderr-{index}", file=sys.stderr, flush=True)
    if args.scenario == "stderr_secret":
        print(goal, file=sys.stderr, flush=True)
    if args.scenario == "long":
        emit({"type": "output", "text": "中" * 1000})
    if args.scenario == "unknown":
        emit({"type": "test-private-type-token"})
    if args.scenario == "leader_exits":
        subprocess.Popen([
            sys.executable,
            "-c",
            "import json,os,signal,time; "
            "signal.signal(signal.SIGTERM,signal.SIG_IGN); "
            "print(json.dumps({'type':'output','text':'child-ready:'+str(os.getpid())}),flush=True); "
            "time.sleep(60)",
        ])
    if args.scenario in {"slow", "resistant", "leader_exits"}:
        time.sleep(60)
    emit({"type": "output", "text": "Mock CLI: 已完成測試"})
    emit({"type": "usage", "input_tokens": 7, "output_tokens": 3, "source": "mock_test_data"})
    if args.scenario == "failure":
        print("Mock CLI test error", file=sys.stderr, flush=True)
        return 1
    emit({"type": "result", "text": "模擬結果（非真實模型輸出）", "session_id": "mock-session-test"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
