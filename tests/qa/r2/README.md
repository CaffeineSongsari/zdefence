# tests/qa/r2 — R2 최종검증관 하네스 (컨셉 재설계 라운드 갱신)

소유: 최종검증관 R2. 제품 코드는 수정하지 않는다. 외부 의존성 없음(Node 24 + 일회성 Vite dev 서버 + 헤드리스 Chromium CDP).

> 컨셉 라운드에서 하네스를 새 시각 기준(대형 레티클·쇼케이스 무리·텔레메트리 분리·유기적 캐릭터·크림슨 강조·무거운 그레인)에 맞춰 갱신했다. 구 상태 주입형 스크립트는 제거하고, 스테이징은 ① `harness.html`에서 실제 `Game` API로 만든 유효 세이브를 `localStorage`에 넣고 타이틀 "계속하기"로 복원, ② `harness.html`이 실제 `GameRenderer`/`CharacterRenderer`/`StructureRenderer`를 직접 구동하는 방식만 사용한다. 디버그 훅은 읽기 전용 스냅샷 + 공식 `setPrepWave/skipCombatWave`만 사용한다.

## 구성
| 파일 | 용도 |
|---|---|
| `harness.html` | 실제 렌더러 모듈을 import하는 Vite 페이지. 모드: `detail`(컨셉 컨택트 시트, actorScale 1.3), `scale`(게임 스케일 시트), `structures`(바리게이트/포탑/기지 시트), `deaths`(사망 접힘 포즈 회귀), `crowd69`(69개체 장면), `crawl`(기어오기+혈흔 자국), `ready`(벤치/유효 세이브 빌더). `window.__r2`: `makeSave`, `runBench`, `runRafBench`, `contractCheck`, `render*` |
| `concept-verify.mjs` | 컨셉 라운드 통합 드라이버: 하네스 시트(컨택트/구조물/사망/군집/기어오기), 컨텍스트 계약, 렌더콜·rAF 벤치(80개체, 그레인/감소모션/DPR2/1080p), 실제 앱 타이틀(1280/1920/1024)·쇼케이스 가시/가림·보스 2/3 UI 밖·사분면/모서리·자세 분포·UI 카드·prep·센서 마커·기지 패널·W1/W8/W12 실제 전투·섬광탄·1920/DPR2·설정 모달 그레인/감소모션·타이틀 재진입·콘솔 에러 |
| `concept-staged.mjs` | 유효 세이브로 최대 방어선(Lv4 포탑 10기·T4 바리게이트 8개·기지 3트랙·위기 42/160) 복원 후 정비/선택/W12 전투 720·1080·1024 캡처 및 rAF. 1280 6블록 표시 회귀, 1024×768 정비/전투에서 `--lm/--rm` 숨김·`pointer-events:none`·기지/HUD 비겹침 DOM 검증(FB-34) |
| `concept-perf.mjs` | FB-37 집중 성능 프로브: 80개체 rAF/렌더콜 3패스 반복(1280 DPR1 그레인 on/off/감소모션, 1920 DPR1, 1280 DPR2) → `evidence/concept-perf-r2.json`(패스별 원본+중앙값/최악) |
| `concept-stats.mjs` | 의존성 없는 PNG 디코더 기반 픽셀 통계(레퍼런스 대비 루마/분위수/암부/명부/L>180·200/클립/적색·핫핑크/블루·그린/그레인/바/밝은 덩어리, 군집 크롭·타이틀 UI 내 적색 점유·프레임 차이) → `evidence/concept-pixel-stats-r2.json` |
| `concept.test.ts` | 컨셉 회귀 테스트: 레티클 레이아웃 64%·표적 선택·락·추적 스무딩, 쇼케이스 38개체 구성/UI 블록 비점유/보스 위치/4모서리·하단/자세 분포/사이클/뷰포트/감소모션 정지, 웨이브 밀도(W1 13, W12 55~65), 팔레트 웜뉴트럴+크림슨 규율 |
| `path-preview.test.ts` | 지도/기지 레이아웃·강제 돌파·진입로 회귀(라운드 2자산) |
| `png-stats.mjs` | 구 PNG 통계 유틸(호환용; `imageStats(file, regions)` 내보냄) |
| `evidence/` | 보고서 인용 소형 JPG·JSON(라운드 1 `*-r2`는 라운드 2 재검증분, 대용량 원본은 `%TEMP%\afterheat-r2-concept` / `afterheat-r2-concept-r2b`) |

## 실행 (저장소 루트)
```powershell
npx.cmd vitest run tests/qa/r2
$env:R2_OUT = "$env:TEMP\afterheat-r2-concept-r2b"
node tests/qa/r2/concept-verify.mjs
node tests/qa/r2/concept-staged.mjs
node tests/qa/r2/concept-perf.mjs
node tests/qa/r2/concept-stats.mjs "$env:R2_OUT"
```
- 각 브라우저 스크립트는 일회성 Vite/브라우저를 띄우고 `finally` 정리 후 `process.exit`한다.
- 브라우저 원본 PNG·JSON은 `%TEMP%\afterheat-r2-concept`에 생성되며 저장소에는 소형 JPG/JSON만 둔다.
