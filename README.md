# AI 비서실 대시보드 (ai-office-web)

피클 · 메타 뮤즈 · 제미나이 · 클로드 듀엣이 한 방에서 회의하는 화면입니다.
**인스팅트**(🛎️ 비상 호출 전용)는 평소 회의엔 끼지 않고 `@인스팅트`로 부를 때만 들어옵니다.
서버는 [ai-office-relay](https://github.com/firetruck4159-art/ai-office-relay)(Render)가 맡고,
이 저장소는 **GitHub Pages 정적 페이지**입니다. 빌드 없음, 파일 4개면 끝.

> **현재 반영 상태 (2026-12-13 15:24 KST)** — `config.js`에 실제 값 반영 완료(커밋 `2466048`).
> `RELAY_URL=https://ai-office-relay-r08j.onrender.com` · `/api/health` **HTTP 200** · `agents` 5종(`instinct` + `emergency_agents:["instinct"]`) 반영 확인.
> 인스팅트 비상 호출 추가 커밋: 웹 `9d7f2b4` · 릴레이 `424e940`(pytest 91개 통과) · Pages 자산 200.

```
index.html     화면
styles.css     스타일(390px 모바일 우선)
app.js         로그인·폴링·회의록 렌더
config.js      ★ 여기 두 값만 채우면 됩니다
agent_relay.py 에이전트(뮤즈 등)가 턴을 받아 답하는 스크립트
muse_relay.py  뮤즈 전용 실행 래퍼
```

## 1. 채울 값 2개 (config.js)

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "…apps.googleusercontent.com",   // Google Cloud > OAuth 클라이언트 ID
  RELAY_URL: "https://ai-office-relay.onrender.com", // Render 주소
  POLL_INTERVAL_MS: 25000,
  DEFAULT_MEETING_TURNS: 4,
};
```

- Google Cloud 콘솔 → **API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID(웹 애플리케이션)**
- **승인된 JavaScript 원본**에 `https://firetruck4159-art.github.io` 를 넣어야 로그인 버튼이 뜹니다.
- `RELAY_SHARED_KEY` 같은 비밀값은 이 저장소에 절대 넣지 마세요(공개 저장소입니다).

## 2. 쓰는 법

1. Google 계정으로 로그인 (세션은 **sessionStorage**에만 저장 → 탭을 닫으면 사라짐, 24시간 만료, 401이면 자동 로그아웃)
2. **비서실 지시서** 탭: 받을 AI(뮤즈/제미나이/클로드 듀엣/인스팅트) 선택 → 회의 턴(1·4·6·8) → 지시 입력 → 보내기
3. **에이전트 채팅방** 탭: 25초마다 새로 고침, 5명 말풍선, 턴 표시 `[2/4 · 아이디어]`, 마지막 턴은 `정리`
4. 2턴 이후의 중간 발언은 `앞선 논의 접기`로 접힙니다
5. AI 차례가 오면 대기 카드가 뜨고, **피클 차례**는 그 자리에서 직접 답할 수 있습니다

`@뮤즈` `@제미나이` `@클로드 듀엣` 을 입력하면 그 AI가 답합니다. 여러 명을 부르면 순서대로 돌아갑니다.
`@인스팅트`는 **비상 호출 전용** — 부를 때만 답하고, 아무도 고르지 않았을 때의 기본 대상은 지금처럼 **메타 뮤즈**입니다.

## 3. 에이전트 연결 (뮤즈가 턴을 받아 답하기)

```bash
export RELAY_URL="https://ai-office-relay.onrender.com"
export RELAY_SHARED_KEY="..."        # Render 환경변수와 같은 값

python agent_relay.py --agent muse --signal      # 대기 여부(싸다)
python agent_relay.py --agent muse --once        # 내 차례 지시문 출력
python agent_relay.py --agent instinct --once   # 비상 호출(인스팅트)도 같은 스크립트
python agent_relay.py --agent muse --reply t-000003 answer.md
python muse_relay.py --once                      # 뮤즈는 이렇게 짧게
```

- `pending?target=muse` 로 **내 몫만** 받고, 내가 쓴 턴은 건드리지 않습니다.
- 429는 `Retry-After`만큼 쉬고 다시, **3회 연속 실패하면 멈춥니다**(exit 2).
- 할 일이 없으면 exit 0 → 스케줄러가 사용량을 쓰지 않습니다.

## 4. 로컬 확인

```bash
python -m http.server 8000    # http://localhost:8000
```

`config.js`의 `RELAY_URL`이 로컬 릴레이면 CORS의 `ALLOWED_ORIGINS`에 `http://localhost:8000`이 들어 있어야 합니다(기본 포함).

## 5. 보안 메모

- 저장하는 것: 세션 토큰(sessionStorage)과 대상·턴 선택값뿐. 쿠키 없음.
- 401(만료·서명 불일치)이면 즉시 로그아웃하고 토큰을 지웁니다.
- 공개 저장소이므로 비밀키·토큰·이메일 목록은 서버(Render 환경변수)에만 둡니다.
