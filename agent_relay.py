#!/usr/bin/env python3
"""AI 비서실 에이전트용 릴레이 클라이언트 (표준 라이브러리만 사용).

60초 폴링 → 내 차례(pending) 확인 → 답변 등록. 에이전트(뮤즈·제미나이·클로드 듀엣·인스팅트)의
세션 안에서 `check.sh`/스케줄로 부르는 용도다.

준비
    export RELAY_URL="https://ai-office-relay.onrender.com"
    export RELAY_SHARED_KEY="..."     # Render 환경변수와 같은 값(채팅·코드에 남기지 말 것)

쓰는 법
    python agent_relay.py --agent muse --signal          # 대기 여부만 확인(싸다)
    python agent_relay.py --agent muse --once            # 내 차례 1건을 지시문으로 출력
    python agent_relay.py --agent muse --once --json     # 기계가 읽기 좋게
    python agent_relay.py --agent muse --reply t-000003 answer.md
    python agent_relay.py --agent muse --reply t-000003 "한 줄 답변"
    echo "답변" | python agent_relay.py --agent muse --reply t-000003 -
    python agent_relay.py --agent muse --feed --limit 20 # 회의록 보기
    python agent_relay.py --agent muse --loop --interval 60

규칙(스크립트가 스스로 지킨다)
- pending 은 `target`이 나인 턴만 받는다. 내가 쓴 턴(source 가 나)은 건드리지 않는다.
- 429 가 오면 Retry-After 만큼 쉬고 다시 시도한다. 3회 연속 실패하면 멈추고 알린다(exit 2).
- 할 일이 없으면 아무것도 하지 않고 exit 0 (사용량 0).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

AGENTS = ("pickle", "muse", "gemini", "claude_duet", "instinct")
LABELS = {
    "pickle": "피클",
    "muse": "메타 뮤즈",
    "gemini": "제미나이",
    "claude_duet": "클로드 듀엣",
    "instinct": "인스팅트",
}
MAX_FAILURES = 3


class RelayError(RuntimeError):
    pass


class Relay:
    def __init__(self, url: str, key: str, agent: str, timeout: float = 20.0) -> None:
        if not url:
            raise RelayError("RELAY_URL 이 없습니다.")
        if not key:
            raise RelayError("RELAY_SHARED_KEY 가 없습니다.")
        if agent not in AGENTS:
            raise RelayError(f"알 수 없는 에이전트: {agent} (가능: {', '.join(AGENTS)})")
        self.base = url.rstrip("/")
        self.key = key
        self.agent = agent
        self.timeout = timeout

    # ---------------------------------------------------------------- HTTP
    def _request(self, method: str, path: str, body: dict | None = None) -> dict:
        data = None
        headers = {"X-API-Key": self.key, "X-Agent": self.agent, "Accept": "application/json"}
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as error:
            payload = {}
            try:
                payload = json.loads(error.read().decode("utf-8") or "{}")
            except Exception:  # noqa: BLE001
                payload = {}
            retry_after = error.headers.get("Retry-After")
            if error.code == 429:
                raise RelayError(
                    f"429 요청 제한 — {retry_after or payload.get('retry_after') or 30}초 뒤에 다시"
                ) from error
            detail = payload.get("detail") or f"HTTP {error.code}"
            raise RelayError(str(detail)) from error
        except urllib.error.URLError as error:
            raise RelayError(f"서버에 닿지 못했습니다: {error.reason}") from error

    # ---------------------------------------------------------------- 기능
    def signal(self) -> dict:
        query = urllib.parse.urlencode({"target": self.agent})
        return self._request("GET", f"/api/muse-chat/signal?{query}")

    def pending(self, limit: int = 5) -> list[dict]:
        query = urllib.parse.urlencode({"target": self.agent, "limit": limit})
        payload = self._request("GET", f"/api/muse-chat/pending?{query}")
        items = payload.get("items") or []
        # 안전장치: 남의 턴, 내가 쓴 턴은 버린다.
        mine = f":{self.agent}"
        return [item for item in items if item.get("target") == self.agent and not str(item.get("source", "")).endswith(mine)]

    def reply(self, turn_id: str, text: str) -> dict:
        return self._request("POST", "/api/muse-chat/reply", {"id": turn_id, "reply": text})

    def feed(self, limit: int = 20) -> dict:
        return self._request("GET", f"/api/agent-chat/feed?limit={int(limit)}")

    def ack(self, ids: list[str]) -> dict:
        return self._request("POST", "/api/muse-chat/ack", {"ids": ids})


def format_task(item: dict) -> str:
    label = LABELS.get(item.get("target", ""), item.get("target", ""))
    lines = [
        f"[{item.get('kind') or '회의'} · {item.get('turn_index')}/{item.get('max_turns')}] {label} 차례"
        f" — {item.get('topic') or '(주제 없음)'} ({item.get('id')})",
    ]
    if item.get("context"):
        lines.append("앞선 발언:")
        for entry in item["context"]:
            speaker = LABELS.get(entry.get("speaker", ""), entry.get("speaker", ""))
            text = " ".join(str(entry.get("text", "")).split())
            lines.append(f"  - {speaker}: {text[:180]}")
    lines.append("")
    lines.append(str(item.get("message") or ""))
    lines.append("")
    lines.append(f"답변: python agent_relay.py --agent {item.get('target')} --reply {item.get('id')} <파일|문장|->")
    return "\n".join(lines)


def retry_after_seconds(message: str, default: float = 30.0) -> float:
    """오류 메시지에 적힌 'N초'를 읽어 대기 시간을 정한다(최대 5분)."""
    match = re.search(r"(\d+(?:\.\d+)?)\s*초", str(message))
    if not match:
        return default
    return min(300.0, max(1.0, float(match.group(1))))


def run_with_retry(action, label: str):  # noqa: ANN001, ANN201
    """429/일시 오류는 Retry-After 만큼 쉬고, 3회 연속 실패하면 멈춘다."""
    failures = 0
    while True:
        try:
            return action()
        except RelayError as error:
            failures += 1
            if failures >= MAX_FAILURES:
                print(f"[중단] {label} 3회 연속 실패: {error}", file=sys.stderr)
                raise SystemExit(2) from error
            wait = retry_after_seconds(str(error))
            print(f"[재시도 {failures}/{MAX_FAILURES - 1}] {label}: {error} — {int(wait)}초 대기", file=sys.stderr)
            time.sleep(wait)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="AI 비서실 에이전트 릴레이")
    parser.add_argument("--agent", default=os.environ.get("AI_OFFICE_AGENT", "muse"), choices=AGENTS)
    parser.add_argument("--url", default=os.environ.get("RELAY_URL", ""))
    parser.add_argument("--key", default=os.environ.get("RELAY_SHARED_KEY", ""), help="가급적 환경변수로만")
    parser.add_argument("--signal", action="store_true", help="대기 여부만 확인")
    parser.add_argument("--once", action="store_true", help="내 차례 1건을 지시문으로 출력")
    parser.add_argument("--json", action="store_true", help="JSON 으로 출력")
    parser.add_argument("--reply", nargs=2, metavar=("TURN_ID", "TEXT_OR_FILE"), help="답변 등록")
    parser.add_argument("--feed", action="store_true", help="회의록 보기")
    parser.add_argument("--limit", type=int, default=20)
    parser.add_argument("--loop", action="store_true", help="주기 실행")
    parser.add_argument("--interval", type=int, default=60, help="루프 간격(초), 기본 60")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        relay = Relay(args.url, args.key, args.agent)
    except RelayError as error:
        print(f"[설정 오류] {error}", file=sys.stderr)
        return 1

    if args.signal:
        payload = run_with_retry(relay.signal, "signal")
        if args.json:
            print(json.dumps(payload, ensure_ascii=False))
        else:
            print("대기 있음" if payload.get("pending") else "대기 없음")
        return 0

    if args.feed:
        payload = run_with_retry(lambda: relay.feed(args.limit), "feed")
        if args.json:
            print(json.dumps(payload, ensure_ascii=False))
            return 0
        for message in payload.get("messages", []):
            label = LABELS.get(message.get("speaker", ""), message.get("speaker", ""))
            print(f"[{message.get('turn_index')}/{message.get('max_turns')} {message.get('kind')}] {label}: {message.get('text')}")
        if not payload.get("messages"):
            print("회의록이 비어 있습니다.")
        return 0

    if args.reply:
        turn_id, raw = args.reply
        if raw == "-":
            text = sys.stdin.read()
        elif os.path.exists(raw):
            with open(raw, "r", encoding="utf-8") as handle:
                text = handle.read()
        else:
            text = raw
        text = text.strip()
        if not text:
            print("[오류] 답변이 비어 있습니다.", file=sys.stderr)
            return 1
        result = run_with_retry(lambda: relay.reply(turn_id, text), "reply")
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        elif result.get("duplicate"):
            print("이미 답변이 기록된 턴입니다. 다음 턴은 만들지 않았습니다.")
        else:
            nxt = result.get("next_turn")
            print(f"등록 완료 — 다음 턴: {nxt['id']} ({nxt['target_label']}, {nxt['kind']})" if nxt else "등록 완료 — 회의 종료")
        return 0

    # 기본 동작: --once
    if args.once or not (args.loop):
        items = run_with_retry(lambda: relay.pending(limit=1), "pending")
        if not items:
            if args.json:
                print(json.dumps({"pending": False}))
            return 0
        item = items[0]
        if args.json:
            print(json.dumps({"pending": True, "item": item}, ensure_ascii=False))
        else:
            print(format_task(item))
        return 0

    while True:
        try:
            signal = relay.signal()
            if signal.get("pending"):
                for item in relay.pending(limit=3):
                    print(format_task(item))
                    print("-" * 60)
            else:
                print("대기 없음", flush=True)
        except RelayError as error:
            print(f"[경고] {error}", file=sys.stderr)
        time.sleep(max(15, args.interval))


if __name__ == "__main__":
    raise SystemExit(main())
