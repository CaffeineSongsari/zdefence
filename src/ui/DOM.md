# UI DOM 계약 (UI/UX팀 내부용)

`src/ui/hud.ts`가 만드는 `.ui-shell` 내부 골격. 모든 텍스트는 `textContent`로만 갱신하고, 정적 마크업/아이콘(`icons.ts`)만 innerHTML로 1회 삽입한다.

## 레이어 (`.ui-shell` 직계 자식)

| 요소 | z-index(권장) | 표시 규칙 |
|---|---|---|
| `#title-screen.title-screen` | 5 | `ui.screen === 'title'`일 때만 |
| `#hud-layer.hud-layer` | 10 | `ui.screen === 'playing'`일 때만 (`hidden` 토글) |
| `#tutorial-panel.tutorial-panel.panel` | 20 | playing && `ui.tutorialVisible` |
| `#wave-banner.wave-banner` | 22 | JS 타이머로 `.is-visible` 토글 (기본 숨김) |
| `#alert-banner.alert-banner` | 23 | JS 타이머로 `.is-visible` 토글 (기본 숨김) |
| `#end-overlay.end-overlay` | 30 | playing && phase `victory`/`defeat` |
| `#modal-layer.modal-layer` | 40 | `ui.modal !== null` |
| `#toast-stack.toast-stack` | 50 | 항상 존재, 자식 `.toast`만 표시 |

`.ui-shell`은 `data-screen`, `data-phase`, `data-reduced-motion` 속성을 갱신한다.
`#hud-layer`는 `pointer-events:none`; 실제 버튼/패널/모달만 `pointer-events:auto`.
전역 `[hidden]{display:none!important}`.

## 상단 바 (`#topbar.topbar`, `topbar.ts`)

`data-mode="prep|combat|end"`, `data-phase`, `.is-paused` 클래스.
`data-mode="prep"`: `#wave-info-prep` 표시 / `#wave-info-combat` hidden. combat: 반대. end: 둘 다 hidden.

```html
<header id="topbar" class="topbar" data-mode="prep" data-phase="prep">
  <div class="topbar__wave">
    <span class="micro-label">WAVE</span>
    <strong id="hud-wave" class="topbar__wave-num tabular">01</strong>
    <span id="hud-phase" class="phase-chip" data-phase="prep">정비</span>
    <span id="hud-paused" class="pause-chip" hidden>일시정지</span>
  </div>
  <div class="topbar__info">
    <div id="wave-info-prep" class="wave-info wave-info--prep">
      <span id="next-wave-name" class="wave-info__name">첫 접촉</span>
      <span id="next-wave-boss" class="tag tag--boss" hidden>보스</span>
      <div id="wave-chips" class="wave-chips"></div>
      <span id="wave-total" class="wave-info__meta tabular"></span>
      <span id="wave-maimed" class="wave-info__meta wave-info__meta--maimed tabular" hidden></span>
    </div>
    <div id="wave-info-combat" class="wave-info wave-info--combat" hidden>
      <span id="combat-wave-name" class="wave-info__name"></span>
      <span id="combat-boss-tag" class="tag tag--boss" hidden>보스</span>
      <div class="wave-progress">
        <div id="combat-progress-bar" class="bar bar--wave" role="progressbar" aria-label="웨이브 처치 진행" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <div id="combat-progress-fill" class="bar__fill"></div>
        </div>
        <span id="combat-progress-text" class="bar__text tabular">처치 0 / 0</span>
      </div>
      <span id="combat-breached" class="wave-info__meta wave-info__meta--danger tabular">침입 0</span>
    </div>
  </div>
  <div class="topbar__stats">
    <div class="stat stat--scrap" title="보유 잔해">
      <span class="micro-label">잔해</span>
      <strong id="hud-scrap" class="tabular">0</strong>
    </div>
    <div class="stat stat--core" id="core-stat">
      <div class="stat__row">
        <span class="micro-label">방호선</span>
        <span id="core-warning" class="core-warning" hidden>위기</span>
      </div>
      <div class="stat__row">
        <div id="core-bar" class="bar bar--core" role="progressbar" aria-label="방호선 내구도" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100">
          <div id="core-bar-fill" class="bar__fill"></div>
        </div>
        <strong id="core-text" class="tabular">0 / 0</strong>
      </div>
    </div>
    <div class="stat stat--best" title="최고 기록">
      <span class="micro-label">최고 기록</span>
      <strong id="hud-best" class="tabular">—</strong>
    </div>
    <div class="topbar__buttons">
      <button id="btn-pause" type="button" class="icon-btn" data-action="pause-menu" aria-label="일시정지 메뉴">[icon pause]</button>
      <button id="btn-settings" type="button" class="icon-btn" data-action="settings" aria-label="설정">[icon settings]</button>
    </div>
  </div>
</header>
```

- `#wave-chips` 자식: `<span class="chip" data-enemy="walker"><span class="chip__count tabular">8</span> 배회자</span>`. 시그니처(`wave|endless|name|chips`)가 바뀔 때만 재생성.
- 진행 바: `#combat-progress-bar`에 `aria-valuenow`, `#combat-progress-fill` width%, 텍스트 `처치 ${killed} / ${total}`. `killed = state.waveRuntime?.killed ?? 0`, `total = state.waveRuntime?.total ?? summary.total`, `breached = state.waveRuntime?.breached ?? 0`; breached>0이면 `--danger` 톤 클래스 `.is-alert` + `침입 N`.
- 방호선: `#core-stat`에 `.is-warning` (ratio <= 0.3), `#core-warning` 표시, fill width%, `aria-valuenow`(0..100), `#core-text` `${hp} / ${maxHp}`.
- `#btn-pause[aria-pressed]`, `#topbar` `.is-paused`: `ui.paused || ui.modal === 'pause'`.
- `ui.meta.bestWave`: `formatBestWave` (`W12`/`—`); `meta`가 optional처럼 비어도 방어.
- `getWaveSummaryForState(state)` (`waveInfo.ts`) 사용; null이면 wave 숫자/`웨이브 N` 폴백.
- `ui.settings` 등 다른 것 필요 없음.

## 하단 독 (`#dock.dock`, `dock.ts`)

```html
<footer id="dock" class="dock">
  <div id="prep-dock" class="dock-panel prep-dock">
    <div class="dock-tools" role="toolbar" aria-label="건설 도구">
      <button type="button" class="tool-card" data-action="tool" data-tool="barricade" aria-pressed="false">
        <span class="tool-card__icon">[icon barricade]</span>
        <span class="tool-card__text">
          <span class="tool-card__name">바리게이트</span>
          <span class="tool-card__meta"><span class="tool-card__cost tabular">20</span><span class="tool-card__unit"> 잔해</span></span>
        </span>
        <span class="tool-card__lock" hidden></span>
        <kbd class="key-hint">1</kbd>
      </button>
      <!-- pistol(2), mg(3), grenade(4): 동일 구조, data-tool / data-action="tool" -->
      <button type="button" class="tool-card tool-card--base" data-action="base" aria-pressed="false">
        <span class="tool-card__icon">[icon base]</span>
        <span class="tool-card__text">
          <span class="tool-card__name">기지 강화</span>
          <span class="tool-card__meta"><span class="tool-card__cost tool-card__cost--text">3개 트랙</span></span>
        </span>
        <kbd class="key-hint">5</kbd>
      </button>
    </div>
    <div class="dock-actions">
      <button id="btn-start-wave" type="button" class="btn btn--primary btn--start" data-action="start-wave" aria-label="웨이브 시작">
        <span class="btn__label">웨이브 시작</span>
        <kbd class="key-hint key-hint--inline">Enter</kbd>
      </button>
    </div>
  </div>

  <div id="combat-dock" class="dock-panel combat-dock" hidden>
    <div class="dock-tools" role="toolbar" aria-label="전투 능력">
      <button type="button" class="tool-card ability-card" data-action="ability" data-ability="flare" aria-pressed="false">
        <span class="tool-card__icon">[icon flare]</span>
        <span class="tool-card__text">
          <span class="tool-card__name">섬광탄</span>
          <span class="tool-card__meta"><span class="ability-card__status" data-role="status">준비됨</span></span>
        </span>
        <span class="ability-card__timer tabular" data-role="timer"></span>
        <kbd class="key-hint">Q</kbd>
      </button>
      <button type="button" class="tool-card ability-card" data-action="ability" data-ability="overdrive" aria-pressed="false">
        <span class="tool-card__icon">[icon overdrive]</span>
        <span class="tool-card__text">
          <span class="tool-card__name">집중 포화</span>
          <span class="tool-card__meta"><span class="ability-card__status" data-role="status">준비됨</span></span>
        </span>
        <span class="ability-card__timer tabular" data-role="timer"></span>
        <kbd class="key-hint">E</kbd>
      </button>
    </div>
    <div class="dock-actions">
      <button id="btn-speed" type="button" class="btn btn--toggle" data-action="speed" aria-label="배속 전환, 현재 1배속">
        <span class="btn__icon">[icon speed]</span><span id="speed-label" class="tabular">1x</span>
        <kbd class="key-hint key-hint--inline">F</kbd>
      </button>
      <button id="btn-pause-dock" type="button" class="btn btn--toggle" data-action="pause-menu" aria-label="일시정지 메뉴">
        <span class="btn__icon">[icon pause]</span><span class="btn__label">일시정지</span>
        <kbd class="key-hint key-hint--inline">Space</kbd>
      </button>
      <div class="combat-progress">
        <span class="micro-label">WAVE <span id="combat-dock-wave" class="tabular">01</span></span>
        <strong id="combat-dock-progress" class="tabular">처치 0 / 0</strong>
      </div>
    </div>
  </div>

  <section id="hint-strip" class="hint-strip" hidden>
    <span class="hint-strip__key">TIP</span><span id="hint-text"></span>
  </section>

  <section id="selection-card" class="panel selection-card" aria-label="선택한 방어물 관리" hidden> ... </section>
  <section id="base-panel" class="panel base-panel" aria-label="기지 강화" hidden> ... </section>
</footer>
```

- 표시: playing일 때만 `#prep-dock`(phase prep), `#combat-dock`(phase combat). victory/defeat/타이틀에서는 둘 다 hidden.
- 도구 카드 상태: `.is-selected` + `aria-pressed`, `.is-locked` + `aria-disabled="true"` + `.tool-card__lock` 표시(문구 `무기고 Lv1 필요`), `.is-unaffordable`(잔해 부족, `aria-label`에 `잔해 부족` 포함). `aria-label`: `${label}, ${cost} 잔해${locked ? ', ' + lockReason : affordable ? '' : ', 잔해 부족'}`.
- 잠긴 도구 클릭: `onAction` 대신 `showToast(lockReason + ' — 무기고를 강화하세요', 'error')` (로컬 토스트). 잠금 아닌 도구 클릭: `{type:'selectTool', tool}` (현재 선택 중이어도 그대로 전달; App이 토글 처리). 기지 버튼: `{type:'selectBase'}`, `.is-selected`/aria-pressed는 `ui.basePanelOpen`.
- 웨이브 시작: `{type:'startWave'}`.
- 능력 카드: `getAbilityViews(state, ui)` 사용. `.is-selected`(targeting, aria-pressed), `.is-active`(overdrive active), `.is-cooldown`, `.is-unavailable`, `disabled`는 `!view.canUse`일 때. status/timer 텍스트는 view 값. 클릭 시 flare targeting이면 `{type:'selectAbility', ability:null}`, 아니면 `{type:'selectAbility', ability:id}`. `aria-label`: `${label} (${hotkey}), ${statusText}`.
- 배속: `#btn-speed`에 `.is-active`(speed===2), `#speed-label` `1x`/`2x`, `aria-pressed`, `aria-label="배속 전환, 현재 2배속"`, 클릭 시 `{type:'setSpeed', speed: ui.speed === 1 ? 2 : 1}`.
- `#btn-pause-dock`: 클릭 `{type:'openModal', modal:'pause'}`.
- 힌트(`#hint-strip`): prep && 선택 없음 && base 패널 닫힘일 때 표시. 텍스트: 도구 없음 → `바리게이트를 놓아 감염자의 동선을 늘리세요 · 숫자키 1~4 도구, 5 기지 강화`; barricade → `설치할 도로 칸을 클릭하세요 · 우클릭/Esc 취소`; 포탑 도구 → `빈 포탑 패드를 클릭하세요 · 우클릭/Esc 취소`. 그 외 숨김.

### 선택 카드 (`#selection-card`)

```html
<header class="selection-card__head">
  <div>
    <span id="sel-kind" class="micro-label">SELECTED // BARRICADE</span>
    <h3 id="sel-name" class="selection-card__name"></h3>
  </div>
  <div class="selection-card__tier">
    <span id="sel-tier-text" class="micro-label tabular">TIER 1 / 4</span>
    <span id="sel-pips" class="pips" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
  </div>
</header>
<div class="hp-row">
  <div id="sel-hp-bar" class="bar bar--hp" role="progressbar" aria-label="선택 대상 내구도" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"><div id="sel-hp-fill" class="bar__fill"></div></div>
  <strong id="sel-hp-text" class="tabular">0 / 0</strong>
</div>
<div class="selection-card__next">
  <div class="selection-card__next-head">
    <span id="sel-next-label" class="micro-label">다음 강화</span>
    <strong id="sel-next-name"></strong>
    <span id="sel-next-cost" class="cost-tag tabular"></span>
  </div>
  <p id="sel-next-desc" class="selection-card__desc"></p>
</div>
<div class="selection-card__actions">
  <button id="btn-sel-upgrade" type="button" class="btn btn--primary" data-action="upgrade-selected"><span id="sel-upgrade-label">강화</span> <span id="sel-upgrade-cost" class="tabular"></span></button>
  <button id="btn-sel-sell" type="button" class="btn btn--danger-ghost" data-action="sell-selected">철거 <span id="sel-refund" class="tabular"></span></button>
</div>
```

- 표시 조건: prep && `ui.selected`가 state에서 발견될 때. 발견 불가면 숨김. 표시 시 `#base-panel`은 숨김(선택 우선).
- 바리게이트: `sel-kind` `SELECTED // BARRICADE`, `sel-name` = `tier.name`, `sel-tier-text` `TIER ${tier} / 4`, pips=tier(1..4), hp bar = `barricade.hp / barricade.maxHp` (`#sel-hp-bar`에 `.is-warning` ratio<=0.3), `sel-hp-text` `${ceil? round hp} / ${maxHp}` (정수 표기).
  - 다음 있음: `sel-next-label` `다음 강화`, `sel-next-name` = next.name, `sel-next-cost` `${next.cost} 잔해` (`is-unaffordable` class if scrap<cost), `sel-next-desc` = `${next.description} 최대 내구도 ${next.maxHp} (강화 시 전량 회복).`
  - 최대: label `최대 단계`, name `강화 완료`, cost '', desc = current tier description.
  - 강화 버튼: `disabled = !next || scrap < next.cost`. 라벨: 가능 `강화 ${cost}`, 잔해 부족 `강화 · 잔해 부족`(disabled), 최대 `최대`(disabled). `aria-label`에 이유 포함.
  - 철거 버튼: `철거 +${refund}` (`#sel-refund` `+${refund}`), `aria-label="철거, ${refund} 잔해 환급"`.
- 포탑: `sel-kind` `SELECTED // TOWER`, `sel-name` = `getTowerLevelDef(type, level).name`, `sel-tier-text` `LV ${level} / 4`, pips=level, hp bar = ratio 1(?) 포탑은 HP가 없음 → 바 대신 풀 상태? 요구사항 "HP 바"는 선택 카드 공통. 포탑은 HP 필드가 없으므로 `sel-hp-bar` 숨김(`.is-hidden` class on `.hp-row`)하고 `sel-hp-text`에 `피해 ${damage} · 사거리 ${range}` 표시? 카드 레이아웃 유지: `.hp-row`에 `.is-stat` 클래스, bar 숨김, `sel-hp-text`=`DPS ${(damage/interval).toFixed(1)}`? 간단히 `sel-hp-bar`의 부모 `.hp-row`에 `.hp-row--stat` + bar hidden, `sel-hp-text`=`피해 ${formatStat(cur.damage)} · 사거리 ${formatStat(cur.range)}`. 좋다.
  - 다음 있음: label `다음 강화`, name next.name, cost `${cost} 잔해`, desc `${next.statLine} — ${next.special}`.
  - 최대: label `최대 단계`, name `강화 완료`, cost '', desc = currentSpecial.
  - 강화 버튼 disabled = !next || scrap < next.cost; 라벨 동일 규칙.
  - 철거 버튼 `철거 +${refund}`.
- 선택 카드 표시 시 `#hint-strip` 숨김.

### 기지 강화 패널 (`#base-panel`)

```html
<header class="base-panel__head">
  <div>
    <span class="micro-label">SHELTER // BASE</span>
    <h3 class="base-panel__title">기지 강화</h3>
  </div>
  <div class="base-panel__core">
    <span class="micro-label">방호선</span>
    <strong id="base-core-text" class="tabular">0 / 0</strong>
    <span id="base-defenders" class="micro-label">방어 인원 0명</span>
  </div>
  <button id="btn-base-close" type="button" class="icon-btn icon-btn--sm" data-action="base-close" aria-label="기지 강화 패널 닫기">[icon close]</button>
</header>
<div class="base-tracks">
  <article class="track-card" data-track="fortify">
    <header class="track-card__head">
      <h4 class="track-card__name">방호 공사</h4>
      <span class="pips" data-role="pips" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="micro-label tabular" data-role="level">LV 0 / 3</span>
    </header>
    <p class="track-card__line"><span class="micro-label">현재</span> <span data-role="current">미적용</span></p>
    <p class="track-card__line track-card__line--next"><span class="micro-label">다음</span> <span data-role="next"></span></p>
    <button type="button" class="btn btn--track" data-action="base-track" data-track="fortify" data-role="buy">강화</button>
  </article>
  <!-- armory, survivors 동일 구조. data-track 값으로 조회 -->
</div>
<footer class="base-panel__foot">
  <div class="repair-info">
    <span class="micro-label">전체 보수</span>
    <strong id="repair-cost" class="tabular">0</strong>
    <span class="micro-label">잔해</span>
  </div>
  <button id="btn-repair-all" type="button" class="btn btn--primary" data-action="repair-all">전체 보수 <span id="repair-btn-cost" class="tabular"></span></button>
</footer>
```

- 표시: prep && `ui.basePanelOpen` && 선택 카드 미표시. `#hint-strip` 숨김.
- 각 트랙: `getBaseTrackView(track, state)`. pips=level, `data-role="level"` `LV ${level} / 3`; current = `currentEffect ?? '미적용'`; next = maxed ? `최대 레벨 달성` : `${nextEffect} · ${nextCost} 잔해`; buy 버튼 disabled = `!view.canUpgrade`. 라벨: maxed `최대`, 부족 `강화 · 잔해 부족`, 가능 `강화 · ${nextCost}`, `aria-label="${label} 강화, 비용 ${nextCost} 잔해"` 등. 카드 `.is-maxed`/`.is-unaffordable` 클래스.
- 헤더: `#base-core-text` `${base.hp} / ${base.maxHp}`; `#base-defenders` `방어 인원 ${defenderCount}명`.
- 전체 보수: `cost = repairAllCost(state.barricades)`. `#repair-cost` `formatInt(cost)`, 버튼 가능 조건 `cost > 0 && state.scrap >= cost` 아니면 disabled. 라벨: cost 0 → `전체 보수` + `#repair-btn-cost` `(보수 불필요)`? 간단히 버튼 텍스트 span: cost 0 `보수 불필요`, 부족 `잔해 부족 · ${cost}`, 가능 `-${cost} 잔해`. `aria-label="전체 보수, ${cost} 잔해"`.
- 클릭 액션: base-track → `{type:'upgradeBase', track}`, repair-all → `{type:'repairAll'}`, base-close → `{type:'selectBase'}`.

## 타이틀 (`#title-screen`, `overlays.ts`)

```html
<section id="title-screen" class="title-screen" aria-labelledby="title-heading">
  <div class="title-screen__inner">
    <p class="micro-label title-screen__eyebrow">THERMAL FEED // CAM-02 // 잔존 열원 감지</p>
    <h1 id="title-heading" class="title-screen__logo">
      <span class="title-screen__ko">잔열</span>
      <span class="title-screen__en">AFTERHEAT</span>
    </h1>
    <p class="title-screen__tagline">도시는 식었고, 방호선에는 아직 열기가 남아 있다.</p>
    <p class="title-screen__desc">꺼져가는 열영상 피드. 좌상단에서 밀려오는 감염자 무리를 막아 우하단 생존자 기지를 지켜라.</p>
    <nav class="title-menu" aria-label="메인 메뉴">
      <button id="btn-title-continue" type="button" class="btn btn--title btn--primary" data-action="continue" hidden>
        <span class="btn__label">계속하기</span><span class="btn__sub">저장된 정비 기록에서 재개</span>
      </button>
      <button id="btn-title-new" type="button" class="btn btn--title" data-action="new-game">
        <span class="btn__label">새 게임</span><span class="btn__sub">웨이브 1부터 캠페인 시작</span>
      </button>
      <div class="title-menu__row">
        <button id="btn-title-settings" type="button" class="btn btn--title btn--ghost" data-action="settings">설정</button>
        <button id="btn-title-help" type="button" class="btn btn--title btn--ghost" data-action="help">조작법</button>
      </div>
    </nav>
    <dl class="title-meta" aria-label="기록">
      <div class="title-meta__item"><dt class="micro-label">최고 기록</dt><dd id="meta-best" class="tabular">—</dd></div>
      <div class="title-meta__item"><dt class="micro-label">캠페인 클리어</dt><dd id="meta-clears" class="tabular">0</dd></div>
      <div class="title-meta__item"><dt class="micro-label">누적 처치</dt><dd id="meta-kills" class="tabular">0</dd></div>
    </dl>
    <p class="title-screen__foot micro-label">12 WAVES // ENDLESS AFTERMATH // CAM-02</p>
  </div>
</section>
```

- `#btn-title-continue`: `hidden = !ui.hasSave`. `#meta-best` = `formatBestWave(meta.bestWave)` (0 → `—`), `clears`, `totalKills` = `formatInt`.
- 타이틀 버튼 액션: continue → `{type:'continue'}`; new-game → `{type:'newGame'}`; settings → `{type:'openModal', modal:'settings'}`; help → `{type:'openModal', modal:'help'}`.

## 모달 (`#modal-layer`, `overlays.ts`)

```html
<div id="modal-layer" class="modal-layer" hidden>
  <div class="modal-backdrop" data-backdrop="true"></div>
  <div class="modal-stack">
    <section id="modal-settings" class="modal modal--settings" role="dialog" aria-modal="true" aria-labelledby="modal-settings-title" hidden> ... </section>
    <section id="modal-help" class="modal modal--help" role="dialog" aria-modal="true" aria-labelledby="modal-help-title" hidden> ... </section>
    <section id="modal-pause" class="modal modal--pause" role="dialog" aria-modal="true" aria-labelledby="modal-pause-title" hidden> ... </section>
    <section id="modal-confirm-new" class="modal modal--confirm" role="dialog" aria-modal="true" aria-labelledby="modal-confirm-new-title" hidden> ... </section>
    <section id="modal-confirm-quit" class="modal modal--confirm" role="dialog" aria-modal="true" aria-labelledby="modal-confirm-quit-title" hidden> ... </section>
  </div>
</div>
```

- 각 모달 공통 헤더: `.modal__head` (`.modal__heading` > micro-label + `h2.modal__title` + 닫기 `button.icon-btn[data-action="close-modal"][aria-label="... 닫기"]` [icon close]), `.modal__body`, `.modal__foot`. 확인 모달 본문 `<p class="modal__text">`, 조작법 팁 목록 `<ul class="help-tips">`.
- **settings**: `.settings-list` 안에
  - 음량: `<div class="setting-row"><label for="setting-volume" class="setting-row__label">음량</label><input id="setting-volume" type="range" min="0" max="100" step="1" value="70" data-setting="volume" aria-label="음량" /><output id="setting-volume-value" for="setting-volume" class="setting-row__value tabular">70</output></div>`
  - 토글 4종(음소거 muted, 그레인 grain, 화면 흔들림 shake, 모션 감소 reducedMotion):
    `<label class="setting-row setting-row--toggle"><span class="setting-row__label">음소거</span><span class="switch"><input id="setting-muted" type="checkbox" data-setting="muted" /><span class="switch__track" aria-hidden="true"><span class="switch__thumb"></span></span></span></label>` (나머지 동일; 설명 `<span class="setting-row__hint">` 추가 가능).
  - 푸터: `<button type="button" class="btn btn--primary" data-action="close-modal">닫기</button>`
  - 입력 이벤트: range `input` → `updateSetting {volume: clamp(Number(value)/100, 0, 1)}` + `#setting-volume-value` 즉시 갱신; checkbox `change` → `updateSetting {[key]: checked}`. `update()`에서 슬라이더 값 동기화 시 **드래그/포커스 중이면 값 덮어쓰지 말 것**(`document.activeElement !== slider`일 때만 value 설정; 어차피 값이 같으면 대입 생략). 체크박스는 checked가 다를 때만 대입.
- **help**: 조작법 표(`.help-table` 또는 `.help-grid`). 마우스: 좌클릭=설치/선택/능력 대상 지정, 우클릭=도구·대상 지정·선택 취소. 키보드: `Enter` 웨이브 시작(정비), `Space` 일시정지, `F` 배속(1x/2x), `Q` 섬광탄, `E` 집중 포화, `1~4` 도구, `5` 기지 강화, `Esc` 취소/모달 닫기. 팁: 정비 단계에서만 건설·강화·철거 가능, 거래 시 자동 저장, 전투 중 새로고침 시 마지막 정비로 복귀, 웨이브 12 클리어 후 잔존 모드. `<kbd>` 사용.
- **pause**: 제목 `일시정지`, 버튼: `계속하기`(`data-action="close-modal"`, primary), `새 게임`(`data-action="open-confirm-new"`), `설정`(`data-action="settings"`), `타이틀로`(`data-action="open-confirm-quit"`).
- **confirmNew**: 제목 `새 게임을 시작할까요?`, 본문 `현재 진행 상황과 저장된 정비 기록이 삭제됩니다.`, 버튼 `취소`(`data-action="close-modal"`) / `새 게임 시작`(`data-action="confirm-new-game"`, primary).
- **confirmQuit**: 제목 `타이틀로 돌아갈까요?`, 본문 `현재 웨이브 진행 상황은 저장되지 않습니다.`, 버튼 `취소`(`data-action="close-modal"`) / `타이틀로`(`data-action="to-title"`).

### 모달 동작/포커스 (`overlays.ts`)

- `ui.modal` 값 → `settings|help|pause|confirmNew|confirmQuit`에 해당하는 섹션만 표시, 나머지 hidden. `#modal-layer`는 modal null이면 hidden.
- `설정`이 pause에서 열린 경우(`prevModal === 'pause' && ui.modal === 'settings'`)를 기억(`settingsFromPause`). 이때 설정의 닫기 버튼/백드롭 클릭은 `{type:'openModal', modal:'pause'}`를 보내고, 타이틀에서 연 설정은 `{type:'closeModal'}`. 그 외 모달의 닫기/백드롭은 `{type:'closeModal'}`.
- 백드롭(`[data-backdrop]`) 클릭 시 위 규칙대로 닫기 액션. 모달 스택 밖(백드롭)만.
- 모달이 열릴 때 해당 다이얼로그의 첫 포커스 가능 요소(없으면 다이얼로그 자체 `tabindex="-1"`)로 포커스 이동. 닫히면 직전 포커스 요소로 복원. 모달 내 `Tab`은 `modal-layer` keydown에서 간단히 순환(포커스 트랩), 다른 키는 가로채지 않음(App이 Esc 처리).
- 엔드 오버레이 표시 시 주요 버튼으로 포커스 이동, 숨김 시 타이틀/새 화면 규칙은 아래.

## 엔드 오버레이 (`#end-overlay`, `overlays.ts`)

```html
<section id="end-overlay" class="end-overlay" role="dialog" aria-modal="true" aria-labelledby="end-title" hidden data-result="victory">
  <div class="end-card panel">
    <span id="end-eyebrow" class="micro-label">CAMPAIGN COMPLETE // WAVE 12</span>
    <h2 id="end-title" class="end-card__title">방호선 사수</h2>
    <p id="end-subtitle" class="end-card__subtitle"></p>
    <dl class="end-stats">
      <div class="end-stats__item"><dt>도달 웨이브</dt><dd id="end-wave" class="tabular">0</dd></div>
      <div class="end-stats__item"><dt>처치</dt><dd id="end-kills" class="tabular">0</dd></div>
      <div class="end-stats__item"><dt>획득 잔해</dt><dd id="end-scrap" class="tabular">0</dd></div>
      <div class="end-stats__item"><dt>플레이 시간</dt><dd id="end-time" class="tabular">00:00</dd></div>
      <div class="end-stats__item"><dt>잃은 바리게이트</dt><dd id="end-barricades" class="tabular">0</dd></div>
      <div class="end-stats__item"><dt>기지 침입</dt><dd id="end-breaches" class="tabular">0</dd></div>
    </dl>
    <div class="end-actions">
      <button id="btn-end-continue" type="button" class="btn btn--primary" data-action="continue-endless">잔존 모드 계속</button>
      <button id="btn-end-restart" type="button" class="btn btn--primary" data-action="restart-run" hidden>다시 시작</button>
      <button type="button" class="btn btn--quiet" data-action="to-title">타이틀</button>
    </div>
    <p id="end-note" class="end-card__note micro-label"></p>
  </div>
</section>
```

- 표시: `ui.screen === 'playing' && (state.phase === 'victory' || state.phase === 'defeat')`.
- victory: `data-result="victory"`, eyebrow `CAMPAIGN COMPLETE // WAVE ${wave}`, title `방호선 사수`, subtitle `마지막 거대체가 쓰러졌다. 잔열은 아직 꺼지지 않았다.`, note `잔존 모드에서는 웨이브가 무한히 이어지고 감염자가 점점 강해집니다.`, `#btn-end-continue` 표시, `#btn-end-restart` hidden. `end-actions` 클래스로 `is-victory`/`is-defeat`를 overlay 또는 card에 반영.
- defeat: `data-result="defeat"`, eyebrow `SHELTER LOST // WAVE ${wave}`, title `방호선 붕괴`, subtitle `기지의 열기가 꺼졌다. 그러나 기록은 남는다.`, note `다시 시작하면 웨이브 1부터 새로 출발합니다.`, continue hidden, restart 표시.
- 통계: `#end-wave` = `${state.wave}` (또는 summary wave), kills = `state.stats.kills`, scrap = `state.stats.scrapEarned`, time = `formatDuration(state.totalTime || state.stats.timePlayed)`, barricades = `state.stats.barricadesLost`, breaches = `state.stats.enemiesBreached` (모두 `formatInt`). meta.bestWave가 있으면 note에 `최고 기록 W${n}`을 덧붙여도 좋음.
- 액션: continue-endless → `{type:'continueEndless'}`, restart-run → `{type:'restartRun'}`, to-title → `{type:'toTitle'}`. 엔드 오버레이가 보이면 `#hud-layer`는 계속 표시하되 오버레이가 위를 덮음(딤+블러).

## 튜토리얼 (`#tutorial-panel`, `overlays.ts`)

```html
<aside id="tutorial-panel" class="tutorial-panel panel" aria-label="첫 실행 안내" hidden>
  <header class="tutorial-panel__head">
    <span class="micro-label">FIELD MANUAL // 01</span>
    <h3 class="tutorial-panel__title">방호선 요원 첫 안내</h3>
  </header>
  <ol class="tutorial-steps">
    <li>정비 단계에서 도구(<kbd>1</kbd>~<kbd>4</kbd>)를 고르고 전장을 클릭해 바리게이트·포탑을 설치하세요.</li>
    <li>바리게이트를 길목에 놓아 감염자의 동선을 늘리세요. 포탑은 빈 패드에만 세울 수 있습니다.</li>
    <li>선택한 방어물은 강화·철거할 수 있고, 기지 강화(<kbd>5</kbd>)로 방호선·무기고·생존자 조직을 올리세요.</li>
    <li>전투에서는 <kbd>Q</kbd> 섬광탄, <kbd>E</kbd> 집중 포화, <kbd>F</kbd> 배속, <kbd>Space</kbd> 일시정지를 쓸 수 있습니다.</li>
  </ol>
  <div class="tutorial-panel__actions">
    <button type="button" class="btn btn--primary btn--sm" data-action="dismiss-tutorial">닫기</button>
    <button type="button" class="btn btn--quiet btn--sm" data-action="dismiss-tutorial">다시 보지 않기</button>
  </div>
</aside>
```

- 표시: `ui.screen === 'playing' && ui.tutorialVisible`. 비차단: 패널은 `pointer-events:none`, 버튼만 `auto`. 두 버튼 모두 `{type:'dismissTutorial'}`.

## 배너/경고/토스트 (`feedback.ts`)

```html
<div id="wave-banner" class="wave-banner" aria-live="polite">
  <span id="wave-banner-kicker" class="micro-label wave-banner__kicker"></span>
  <strong id="wave-banner-title" class="wave-banner__title"></strong>
  <span id="wave-banner-sub" class="wave-banner__sub"></span>
</div>
<div id="alert-banner" class="alert-banner" role="alert">
  <span class="alert-banner__mark">!</span>
  <span id="alert-banner-text" class="alert-banner__text"></span>
</div>
<div id="toast-stack" class="toast-stack" role="status" aria-live="polite"></div>
```

- `#wave-banner`: 기본 숨김 CSS(`opacity:0; visibility:hidden`), 표시 시 `.is-visible` + `data-tone="info|danger|success"`. JS 타이머(~3.2초)로 제거. `#alert-banner` 동일하게 `.is-visible` + `data-tone="danger"`, ~2.4초.
- 토스트: `<div class="toast toast--error" data-tone="error"><span class="toast__mark"></span><span class="toast__text">...</span></div>` (`textContent`만 사용), 2.8초 후 제거, 최대 4개, 동일 문구+톤 중복 방지.
- `handleEvents(events)` 처리(`hud.ts`에서 Feedback으로 위임):
  - `waveStart`: 배너 kicker `WAVE ${pad2(wave)}`, title = `${name || '웨이브 ' + wave}`, sub = `${total}개체 출현` + (`isBoss` ? ` · 거대체 출현` : ''), tone = isBoss ? 'danger' : 'info'.
  - `waveClear`: 배너 kicker `WAVE ${pad2(wave)} CLEAR`, title `웨이브 ${wave} 정리 완료`, sub = `보상 +${reward} 잔해` + (`nextWave != null` ? ` · 다음 웨이브 ${nextWave}` : '') + ` · 바리게이트 20% 자동 회복`, tone 'success'.
  - `victory`/`defeat`: 오버레이가 phase로 표시되므로 배너 생략.
  - `enemyBreached`: 같은 호출 안의 침입을 합산해 경고 1회: `기지 침입! 방호선 -${sumDamage}` (tone danger).
  - `bossPhase`: 경고 `거대체 ${phase}단계 — 광기 돌입` (phase 3이면 `거대체 3단계 — 사족 돌진`). 같은 호출에 침입 경고가 함께 있으면 `거대체 N단계 — … · 기지 침입! 방호선 -N` 한 줄로 합쳐 표시.
  - `barricadeBroken`: 토스트 error `바리게이트 파괴됨 (${BARRICADE_TIERS[tier].name})` — 같은 호출에 여러 개면 1회.
  - `abilityFlare`: 토스트 info `섬광탄 발동 — 범위 내 감염자 기절`; `abilityOverdrive`: 토스트 success `집중 포화 발동 — 6초간 연사 +40%`.
  - `baseUpgraded`: 토스트 success `${BASE_UPGRADES[track].label} Lv${level} 강화 완료`; `repairAll`: 토스트 success `전체 보수 완료 — ${cost} 잔해` (cost>0일 때).
  - 알 수 없는 이벤트 무시.

## 클래스 상태 요약 (CSS가 스타일링)

- 공용: `.is-selected`, `.is-locked`, `.is-unaffordable`, `.is-active`, `.is-cooldown`, `.is-unavailable`, `.is-warning`, `.is-alert`, `.is-maxed`, `.is-paused`, `.is-visible`, `.is-leaving`.
- `.micro-label`(영문 자간 넓은 라벨), `.tabular`(tabular-nums), `.bar` > `.bar__fill`, `.pips` > `i.is-on`, `.btn` 변형(`--primary`, `--ghost`, `--quiet`, `--toggle`, `--track`, `--start`, `--title`, `--sm`, `--danger-ghost`), `.icon-btn`(`--sm`), `.icon`, `.panel`, `.chip`, `.tag.tag--boss`, `.key-hint`(`--inline`), `.switch` > `.switch__track` > `.switch__thumb` + `input:checked + .switch__track`.
- 버튼 최소 터치 타깃 40px, `:focus-visible` 링, `[hidden]` 강제 숨김, `data-reduced-motion="true"`에서 애니메이션/트랜지션 최소화.
