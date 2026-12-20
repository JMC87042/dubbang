// 기본으로 넣어두는 유튜브 밈 클립 (밈 자막 모드: 소리 끄고 자막으로 더빙)
// [영상ID, 시작초, 제목]
export const SEEDS = [
  ['yj4c5zkp3Yo', 0, '무야호 (원본)'],
  ['b2Nbtogl7NI', 0, '무한도전 무야호 원본'],
  ['UXYvdwKv8eo', 0, '[무한도전] 액션이 어떻게 되는지 아세요?'],
  ['QGTlOnUabvA', 0, '박명수 전설의 아유 하기싫어'],
  ['sRqhiGst568', 0, '[무한도전] 무한상사 종무식'],
  ['ZqVespdTudI', 20, '무한상사 레전드 드립'],
  ['YFuUJc6PaF0', 0, '무한상사 호프집 장면'],
  ['oXg7OLYb5Ig', 0, '[1박2일] 강호동 레전드 짤 원본'],
  ['6Lu5QMfSzjs', 0, '주성치 영화 레전드 짤 원본'],
  ['xvin2LtaUpk', 0, '김숙 쿨한 한마디 레전드'],
  ['BgjHEkhf7Co', 0, '진지한데 웃긴 데프콘'],
  ['1MNOO2xe8cw', 0, '자는 중입니다만 (일본 예능)'],
  ['atOuotkLrlo', 0, '커피프린스 레전드 명장면'],
  ['9-jhXBfOEEA', 0, '아침드라마 명장면 모음'],
  ['2HdnF0qgXzQ', 0, 'K-드라마 명장면 패러디'],
  ['Zl1TlAsZm8Q', 60, 'TV 레전드 웃긴장면 모음'],
  ['katZLFHWbGo', 30, '한국 드라마/영화 밈 모음']
];
export function seedClip([videoId, start, title]) {
  const len = 30, cnt = 3, seg = len / cnt;
  return {
    kind: 'youtube', videoId, title, start, end: start + len, muteAll: true, seed: true,
    blanks: Array.from({ length: cnt }, (_, i) => ({
      start: +(start + i * seg + 0.6).toFixed(1), end: +(start + (i + 1) * seg - 0.6).toFixed(1),
      speaker: '', hint: i === 0 ? '첫 대사' : i === cnt - 1 ? '마지막 한마디' : '', voice: ['man', 'woman', 'kid'][i]
    }))
  };
}
