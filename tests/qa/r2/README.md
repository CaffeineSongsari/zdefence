# tests/qa/r2 — R2 독립 검증 하네스 (라운드 2 갱신)

소유: 최종검증관 R2. 제품 코드는 수정하지 않는다. 외부 의존성 없음(Node 24 + 일회성 Vite dev 서버 + 헤드리스 Chromium CDP).

> 라운드 2에서 디버그 API가 읽기 전용 스냅샷으로 바뀌어(R4 FB-06) 상태 주입 방식을 제거했다. 스테이징은 ① `harness.html`에서 실제 `Game` API로 만든 유효 세이브(`makeSave`)를 `localStorage`에 넣고 타이틀 "계속하기"로 복원, ② `harness.html`이 실제 `GameRenderer`/`CharacterRenderer`/`StructureRenderer`를 직접 구동하는 방식만 사용한다.

## 구성
| 파일 | 용도 |
|---|---|
| `harness.html` | 실제 렌더러 모듈을 import하는 Vite 페이지. 모드: `detail`(캐릭터 컨택트 시트), `scale`(게임 스케일 시트), `structures`(바리게이트/포탑/기지 시트), `deaths`(사망 접힘 포즈), `crowd69`(69개체 밀집 장면), `crawl`(기어오기+혈흔 자국), `ready`(벤치/세이브 빌더). `window.__r2`: `makeSave`, `runBench`, `runRafBench`, `contractCheck`, `render*` |
| `round2-verify.mjs` | 라운드 2 통합 드라이버: 시트/계약/컨텍스트, 렌더콜·rAF 벤치, 타이틀/정비/기지패널/그레인 끔, 유효 세이브 기반 위기·최대 업그레이드·선택·강제 돌파·실 웨이브 12(2x)·섬광탄 지정·1920/DPR2 캡처 |
| `path-preview.test.ts` | R2 자체 회귀 테스트: 강제 돌파 `breachCells`, B 슬랩 스캔/기지 footprint/방화선 apron/앵커 5개 비겹침(720p·1080p, fortify 0~3), 진입로 3곳 표식 |
| `png-stats.mjs` | 의존성 없는 PNG 디코더 + 루미넌스 평균/표준편차, 밝은 픽셀(L>180), 채도/적갈색 비율 통계 |

## 실행 (저장소 루트)
```powershell
npx.cmd vitest run tests/qa/r2/path-preview.test.ts
$env:R2_OUT = "$env:TEMP\afterheat-r2"
node tests/qa/r2/round2-verify.mjs
node tests/qa/r2/png-stats.mjs "$env:R2_OUT" h02-prep-fresh-1280.png i01-real-wave12-t5s-1280.png
```
- `round2-verify.mjs`는 약 2분간 일회성 Vite/브라우저를 띄우고 `finally`에서 정리 후 `process.exit`한다.
- 스크린샷·JSON은 `%TEMP%\afterheat-r2`에 생성되며 저장소에 커밋하지 않는다. 보고서 인용용 소형 크롭만 `docs/reviews/round-1/assets/r2-r2-*`에 둔다.
- 참고: 일시정지 중에는 단축키(Q 등)가 차단되므로(R4 FB-03) 섬광탄 지정 캡처는 실시간 전투 중에 수행한다.
