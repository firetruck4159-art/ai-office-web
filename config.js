/*
 * AI 비서실 — 대시보드 설정
 * ───────────────────────────────────────────────
 * ① GOOGLE_CLIENT_ID : Google Cloud > 사용자 인증 정보 > OAuth 클라이언트 ID (웹 애플리케이션)
 *                       '승인된 JavaScript 원본'에 이 대시보드 주소를 넣어야 합니다.
 * ② RELAY_URL        : Render에 올린 ai-office-relay 주소 (끝에 / 없이)
 * 비밀값(RELAY_SHARED_KEY, GITHUB_TOKEN 등)은 절대 이 파일에 넣지 마세요.
 * 이 파일은 공개 저장소(GitHub Pages)에 그대로 올라갑니다.
 */
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "YOUR_GOOGLE_CLIENT_ID.apps.googleusercontent.com",
  RELAY_URL: "https://YOUR-RELAY.onrender.com",
  POLL_INTERVAL_MS: 25000,
  DEFAULT_MEETING_TURNS: 4,
};
