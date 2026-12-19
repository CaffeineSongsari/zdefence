# UI (`src/ui`) — 통합 메모

- `hud.ts`가 `../styles.css`를 import하므로 `Hud`를 import하면 스타일이 함께 로드된다(구조: `styles.css` 레이아웃 스켈레톤 + `concept-base.css` 토큰·피드 프레임/이펙트·텔레메트리·타이틀 + `concept-hud.css` 상단바·독·패널 + `concept-overlays.css` 버튼·모달·토스트·배너). 공개: `Hud`, `HudCallbacks`; `types.ts`의 `ModalId`, `UiState`, `UIAction`.
- 사용: `const hud = new Hud(uiRoot, { onAction })` → 매 프레임 `hud.update(game.state, ui)` → 이벤트 배치마다 `hud.handleEvents(events)` → 필요 시 `hud.showToast(msg, tone)` / `hud.destroy()`.
- `onAction` 매핑은 계약(5.2)과 동일: `newGame`/`continue`/`confirmNewGame`/`toTitle`/`restartRun`/`continueEndless`/`startWave`/`setSpeed`/`selectTool`/`selectBase`/`selectAbility`/`upgradeSelected`/`sellSelected`/`repairAll`/`upgradeBase`/`openModal`/`closeModal`/`updateSetting`/`dismissTutorial`.
- 도구 버튼은 잠금(무기고 레벨 부족)이면 액션 없이 로컬 오류 토스트만 띄운다. 잔해 부족 도구는 선택 가능(스타일로 표시). `selectTool`은 같은 도구 클릭도 그대로 전달하므로 App이 `null` 토글을 처리한다.
- `selectAbility`: 섬광탄은 `'flare'`(대상 지정 시작), 지정 중 재클릭은 `null`; 집중 포화는 `'overdrive'` 즉시 발동 요청. 정비 중에는 App이 `activeAbility`를 무시/초기화하면 된다.
- `selectBase`는 `basePanelOpen` 토글. 패널 닫기 버튼도 `selectBase`를 보낸다. `Esc`/캔버스 입력 처리는 App 담당이며 UI는 전역 키를 가로채지 않는다(모달·승패 오버레이가 열려 있는 동안 UI가 배경 레이어를 `inert`로 만들고 document 캡처로 `Tab`/`Shift+Tab`과 `focusin`을 다이얼로그 안에 가둔다).
- 모달 닫기: 일시정지에서 연 설정은 `openModal('pause')`로 복귀, 그 외 닫기/백드롭은 `closeModal`. `Esc`로 설정을 닫을 때도 일시정지로 복귀시키려면 App이 동일 규칙을 적용하면 된다.
- 승리/패배 오버레이는 `state.phase`로 표시되며 `continueEndless`/`restartRun`/`toTitle`을 보낸다. 튜토리얼 두 버튼은 모두 `dismissTutorial`(App이 `tutorialSeen=true` 저장). 첫 실행 튜토리얼은 정비 중 기지 패널/선택 카드가 열리면 일시적으로 접히고(`ui.tutorialVisible` 유지) 닫히면 다시 보인다.
- 쿨다운/사용 중 능력, 잔해 부족·최대 상태의 강화/기지 구매/전체 보수 버튼은 네이티브 `disabled` 대신 `aria-disabled="true"`다. 클릭해도 동일한 `UIAction`(`selectAbility`/`upgradeSelected`/`upgradeBase`/`repairAll`)을 보내므로 App이 게임 실패 사유를 토스트로 보여 줘야 한다(키보드 시도와 동일 문구).
- 색 규율: 무채색·웜그레이 명도 계열 + 크림슨/로즈 레드 패밀리만 사용한다(쿨톤·주황·갈색 금지). 레드는 위협·표적·오류·키 표시·선택·위기 등에 폭넓게 허용하며, 텍스트 AA 대비 ≥4.5:1과 비색상 단서(점선/빗금/반전/문구)를 함께 유지한다(`tests/ui/color-discipline.test.ts` 회귀).
- 장식 텔레메트리: `telemetryModel.ts`(순수 파생) + `telemetry.ts`(정적 DOM 오버레이, 모달/결과/타이틀·≤900px에서 숨김, 901–1200px에서는 `--lm`/`--rm` 숨김·`--bl`을 힌트 스트립 위로 이동), 피드 프레임/이펙트는 `frame.ts`(코너 브래킷은 14px 레터박스 바 안쪽에 배치). 모두 `pointer-events: none`·`aria-hidden="true"`이며 캔버스 입력을 가로막지 않는다.
- 정비 웨이브 정보는 `src/game/waves.ts`의 `getWavePreview(wave, endless)`를 사용하고(캐시), 전투/결과는 `state.waveRuntime`을 우선 사용한다.
- 순수 헬퍼는 `format.ts`·`uiLogic.ts`(+ `tests/ui/{format,regression,color-discipline}.test.ts`), 내부 DOM 계약은 `DOM.md` 참고.
