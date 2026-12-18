# 팀 진행 현황 (메인 관리)

## 구현팀
| 팀 | 상태 | 매니저 세션 | 산출물/검증 요약 | 남은 일 |
|---|---|---|---|---|
| 음향팀 | ✅ 2차 완료 | ses_d77d580efffe7twl45FKySerw4 | 총기·유탄·폭발·기계음 2차 고도화: `plan.ts`, `gunPlan.ts`, `sfx.ts`, `audio.ts`, `docs/AUDIO-REFERENCE.md`. 오디오 테스트 113/113(4파일), 전체 typecheck 0. API/이벤트 변경 없음. WebGame 코드/WAV 미복사(측정·기법 참고) | R4 최신 기준 음향 재검증, 실청취 한계 명시 |
| 전투 시스템팀 | ✅ 완료 | ses_d77d580faffeDWixfEpDtiIprM | `src/game/**` 전체 + `tests/game/*` — 237/237 통과, typecheck 0, 캠페인 12W·잔존 13~16 봇 클리어 검증. 기지 좌표 `BASE_CENTER(12.55, 8.25)`로 조정, 맵 교체(63 설치칸, 패드 10) | 통합 후 실제 맵·기지 시각 정합성 최종 확인 |
| 캐릭터 구현팀 | ✅ 완료 | ses_d77d580faffdYjHrOQhh0yuLQU | `src/render/characters.ts`, `character*.ts`, `rig*.ts`, `tests/characters/*` — 75/75 통과, `npm test` 전체 635/635, typecheck 0, 헤드리스 Edge 컨택트 시트 시각 검수 | 통합 후 실제 전장 스케일·가독성 최종 확인 |
| 월드·열영상 렌더팀 | ✅ 완료 | ses_d77d580f8ffet3M2UY6gKGly64 | `src/render/{palette,projection,contracts,thermal,terrain,structures,fx,renderer}.ts`, `tests/render/*` — 148/148 통과, 전체 typecheck 0, headless Chrome 720p/1080p/DPR2 시각 검증, GPU 실측 4~14.5ms | 통합 시 실제 맵·캐릭터 연동 최종 확인 |
| UI/UX팀 | ✅ 완료 | ses_d77d580f2fferh7lhLDSjK2JaA | `index.html`, `src/styles.css`, `src/ui/**`, `tests/ui/format.test.ts` — 133/133 통과, CDP 스모크 113/113, 1280×720·1920×1080 스크린샷 확인 | 통합 시 설정 모달 복귀 출처 처리, `playUi` 연결 |
| 통합/QA팀 | ✅ 1차 완료 | ses_d7783ce27ffe9mgvFzhhNtGTDK | `src/app.ts`, `src/main.ts`, `src/integration/*`, `tests/integration/*`(140), `tests/e2e/*` CDP 하네스, 배포 워크플로, README. typecheck 0, 전체 790/790, build 통과, E2E 144/144·콘솔 에러 0. `index.html` favicon 1건 최소 패치 | 검증관 피드백 반영 후 최종 빌드/테스트 |

## 최종검증관 (1차 통합 후 투입)
| ID | 역할 | 세션 | 상태 |
|---|---|---|---|
| R1 | 시뮬레이션·밸런스·세이브 | ses_d77689f7affeKIPio2SkAa2k4v | ✅ 라운드 1·2: FB-01~04 전부 VERIFIED |
| R2 | 캐릭터·비주얼·열영상·성능 | ses_d77689f77ffe0ZqqEW5v1iAmzx | ✅ 라운드 1·2: FB-11~18 전부 VERIFIED |
| R3 | UI/UX·접근성·조작 | ses_d77689f68ffeigxH62O2OILaUe | ✅ 라운드 1~4: FB-19~26·FB-27(R3-09) 전부 VERIFIED, audit 77/77·regressions 0/0 |
| R4 | 통합·E2E·배포·음향 | ses_d77689f68ffd47lrFz4aQOOcib | ✅ 라운드 1·2 + 최종 클린 회귀 PASS: FB-05~10 VERIFIED, 신규/재오픈 0 |

## 참고 자료 / 전역 Skill
- WebGame 총기 사운드 레퍼런스(읽기 전용): `C:\Users\82352\source\VSCode\WebGame` (`AUDIO-REDESIGN.md`, `src/client/gunAudio.ts`, `src/shared/gunAudioMath.ts`, `public/sounds/*.wav`, `public/sounds/LICENSES.md`).
- 전역 skill 등록: `C:\Users\82352\.config\opencode\skills\webgame-gun-audio-reference\SKILL.md` + `scripts/analyze-wav.mjs`.
- 원칙: 레퍼런스 코드/WAV를 복사·번들하지 않고, 측정·기법 참고 후 독립 WebAudio 합성으로 구현(외부 오디오 파일 없음 유지).

## 통합 시 반영할 메모
- 음향: 첫 pointerdown/keydown에서 `audio.unlock()`; 매 프레임 `audio.update(state.phase, base.hp/base.maxHp, bossActive, dt)`; `drainEvents()` 결과를 `audio.handleEvents(events)`에 그대로 전달; 타이틀은 `phase='prep'`으로 update; `playUi`는 클릭/오류/확인에 연결 권장.
- 음향 추가 export: `MAX_VOICES`, `MAX_EVENTS_PER_CALL`, `THROTTLE_WINDOWS`, `DEFAULT_VOLUME`, `isBusyEventType`. 계약(`types.ts`/CONTRACTS.md) 변경 없음.
