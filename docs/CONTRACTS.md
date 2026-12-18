# 팀 계약서 — 파일 소유권 · API · 이벤트

이 문서는 팀 간 충돌을 막기 위한 기술 계약이다. 제품 요구는 `docs/SPEC.md`, 공유 타입은 `src/game/types.ts`, 초기 수치/상수는 `src/game/config.ts`에 있다.

## 0. 공통 규칙
- **작업 환경**: Windows / PowerShell. `npm.ps1`이 차단되어 있으므로 반드시 `npm.cmd`, `npx.cmd`를 사용한다. Node 24, 의존성 설치 완료.
  - 타입 검사: `npm.cmd run typecheck`
  - 테스트: `npm.cmd test` (특정 파일: `npx.cmd vitest run tests/path/to.test.ts`)
  - 빌드: `npm.cmd run build`
- **런타임 의존성 추가 금지** (Vite/TS/Vitest 개발 의존성 외 외부 라이브러리 없음). 외부 이미지·음원·폰트·네트워크 호출 금지.
- **소유 파일만 수정**한다. 다른 팀 파일은 읽기만 한다. 공유 파일(`src/game/types.ts`, `src/game/config.ts`, `docs/*`)은 메인/테크리드가 관리하며, 전투팀만 `config.ts`의 수치/상수 추가·조정이 가능하다(기존 export 이름/의미 유지). `types.ts` 변경이 꼭 필요하면 매니저 보고에 명시한다.
- 다른 팀이 아직 파일을 만들지 않아 전체 `typecheck`가 실패할 수 있다. 자기 모듈과 테스트를 우선 검증하고, 없는 파일을 임의로 대신 만들지 말 것(단, 월드 렌더러가 `characters.ts`를 import해야 하는 경우 계약 시그니처에 맞춘 최소 스텁을 두는 것은 허용하되 캐릭터팀 산출물로 덮어쓰지 말 것).
- 진행 중인 개발 서버(`vite`)를 백그라운드에 계속 띄우지 않는다. 빌드/테스트는 일회성으로 실행한다.
- 각 팀은 **매니저 1명 + 팀원 서브에이전트들**로 움직인다. 매니저는 팀원에게 파일 단위로 작업을 위임하고, 산출물을 직접 읽고 실행해 검토한 뒤 지적/수정 지시를 내리고, 최종 보고는 **25줄 이내**로 요약한다(변경 파일, 테스트 결과, 남은 이슈/계약 변경).
- 파일 인코딩 UTF-8, UI 문구 한국어.

## 1. 팀 구성과 파일 소유권

| 팀 | 소유 파일 | 비고 |
|---|---|---|
| 메인/테크리드 | `docs/**`, `src/game/types.ts`, 초기 `config.ts`, `package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`(초기) | 최종 검증/조정 |
| **전투 시스템팀** | `src/game/**` (`types.ts` 제외; `config.ts`는 수치 조정 가능), `tests/game/**` | 시뮬레이션·경제·웨이브·세이브 |
| **캐릭터 구현팀** | `src/render/characters.ts`, `src/render/character*.ts`, `src/render/rig*.ts`, `tests/characters/**` | 감염자 절차적 관절 리그·기괴한 행동·생존자 |
| **월드/열영상 렌더팀** | `src/render/projection.ts`, `thermal.ts`, `terrain.ts`, `structures.ts`, `fx.ts`, `renderer.ts`, `palette.ts` 등 `src/render/**` 중 캐릭터팀 파일 제외, `tests/render/**` | 쿼터뷰·지형·구조물·이펙트·열영상 후처리 |
| **UI/UX팀** | `index.html`, `src/styles.css`, `src/ui/**`, `tests/ui/**` | 타이틀/HUD/독/모달/토스트/스타일 |
| **음향팀** | `src/audio/**`, `tests/audio/**` | WebAudio 절차적 SFX·앰비언스 |
| **통합/QA팀** | `src/main.ts`, `src/app.ts`, `src/integration/**`, `.github/workflows/**`, `README.md`, `tests/integration/**`, `tests/e2e/**` | 모듈 연결·입력·저장 흐름·배포·최종 QA |

---

## 2. 전투 시스템팀 계약 (`src/game/**`)

### 2.1 필수 파일과 export
- `rng.ts`: 시드 기반 난수(결정적). 내부 구현 자유.
- `map.ts`:
  ```ts
  export const TILE_MAP: readonly string[]; // GRID_H개 행, 각 행은 GRID_W 길이. y=0..GRID_H-1 순서.
  // 문자: '.' road, 'p' protected, 'T' pad, 'B' base, '#' blocked
  export function getTileKind(x: number, y: number): TileKind;
  export function isInsideGrid(x: number, y: number): boolean;
  export function cellKey(x: number, y: number): string; // `${x},${y}`
  export function cellCenter(cell: CellCoord): Vec2;     // {x: cell.x+0.5, y: cell.y+0.5}
  export interface TowerPad { index: number; cell: CellCoord; x: number; y: number; }
  export const TOWER_PADS: readonly TowerPad[];          // 정확히 10개, index 0..9
  export function isBarricadeBuildableCell(x: number, y: number): boolean; // 도로이고 보호구역/점유 아님
  ```
  맵은 14×10. 진입로(좌상단 바깥) 2~3곳, 기지(우하단)는 `B` 타일과 `BASE_CENTER` 부근. 타워 패드 10곳. 바리게이트 설치 가능 칸은 충분히 많되 진입로 첫 2칸/기지 앞 apron은 `protected`. `BASE_CENTER`, `DEFENDER_ANCHORS`(config)와 시각적 기지 위치가 맞도록 하고, 필요하면 config 상수를 조정해도 된다.
- `pathfinding.ts`: 유도장 계산(감염자 유형별/표준). 표준 경로 미리보기 API 제공.
- `economy.ts`: 건설/강화/철거/보수/기지 강화 비용·환급 계산. `Game`이 사용.
- `waves.ts`: 12개 캠페인 웨이브 + 잔존 모드(13+) 생성. `getWavePreview(wave, endless)`, `buildWave(wave, endless)` 등. `SpawnEntry`의 `limbs`(기형 개체), `hpMultiplier`, `speedMultiplier`, `rewardMultiplier` 채움.
- `combat.ts`: 전투 스텝(이동, 바리게이트 공격, 포탑·방어 인원 사격, 유탄·폭발·잔열, 절단, 상태이상, 능력, 승패).
- `save.ts`: 아래 시그니처.
- `game.ts`: 아래 `Game` 클래스.
- `tests/game/**`: 유도장, 절단/기어오기/발악/보스 단계, 포탑 Lv4 효과, 바리게이트/기지/환급, 세이브 검증, 웨이브 전환·승패·능력 쿨다운, 밸런스 시뮬레이션.

### 2.2 `Game` 공개 API (`src/game/game.ts`)
```ts
export class Game {
  readonly state: GameState; // 소비자는 읽기만 한다.
  constructor(init?: { save?: RunSaveV1 | null; seed?: number }); // save 있으면 복원, 없으면 새 게임
  static newGame(seed?: number): Game;
  static fromSave(save: RunSaveV1): Game;

  /** 쌓인 이벤트를 복사해 반환하고 큐를 비운다. 프레임당 한 번만 호출. */
  drainEvents(): GameEvent[];

  /** 전투 시뮬레이션 진행. phase !== 'combat'이면 no-op. 큰 dt도 내부 서브스텝(<=1/60 권장)으로 안전 처리. */
  update(dt: number): void;

  // 정비 액션 (성공 시 phase prep, 실패 시 ActionResult)
  placeBarricade(cell: CellCoord): ActionResult;
  upgradeBarricade(id: number): ActionResult;
  sellBarricade(id: number): ActionResult;
  buildTower(cell: CellCoord, type: TowerType): ActionResult;
  upgradeTower(id: number): ActionResult;
  sellTower(id: number): ActionResult;
  repairAllBarricades(): ActionResult;
  upgradeBase(track: BaseTrack): ActionResult;

  startWave(): ActionResult;       // prep → combat, 웨이브 런타임/유도장/능력 쿨다운 초기화, waveStart 이벤트
  continueEndless(): ActionResult; // victory → prep, endless=true, wave=13
  useAbility(ability: AbilityId, target?: Vec2): ActionResult; // combat 전용. flare는 target 필수

  // 조회
  getUpcomingWave(): WavePreview;  // prep: 다음 웨이브, combat/victory/defeat: 현재 웨이브
  getValidCells(tool: ToolId): CellCoord[]; // 구조적으로 설치 가능한 칸(잔해 부족/해금 여부와 무관하게 구조 유효?)
  getPathPreview(extraBarricadeCell?: CellCoord | null): PathPreview; // 현재 + 가상 바리게이트 1칸 반영
  getRepairCost(): number;         // 전체 보수 비용(잔해), 부족분 없으면 0
  getBarricadeAt(cell: CellCoord): Barricade | undefined;
  getTowerAt(cell: CellCoord): Tower | undefined;
  toSave(): RunSaveV1 | null;      // prep일 때만 저장본, 그 외 null
}
```
- `getValidCells(tool)`: 렌더러 하이라이트용. `'barricade'`는 설치 가능한 빈 도로 칸. 포탑 도구는 빈 패드 중 **해금된** 패드(무기고 레벨 조건 충족)를 반환. 잔해 부족은 포함해도 됨(클릭 시 실패 메시지) — 단, 해금 안 된 포탑은 제외.
- `getPathPreview(extra)`: 표준(배회자) 유도장 기준. `routes`는 각 진입로에서 시작하는 연속 타일 좌표 폴리라인(최대 3개), `breachCells`는 경로상 부수게 되는 바리게이트 칸, `routeLength`는 대표 경로 칸 수. `extra`가 유효한 바리게이트 설치 칸이면 가상 배치를 반영.
- 액션 실패 메시지는 한국어 사용자 노출 문구로 채운다(예: "잔해가 부족합니다").
- 바리게이트/기지 강화 시 최대 내구도 변경과 현재 내구도 처리, 자동 회복, 보수 비용은 `docs/SPEC.md` 5·7절을 정확히 따른다. 강화/건설/철거 후 유도장·경로 캐시를 무효화한다.
- 전투 중 `update`가 웨이브 클리어/승리/패배를 처리하고 `waveClear`(+ `victory`/`defeat`) 이벤트를 낸다. `phase==='victory'`는 12웨이브 클리어 시(비잔존), 패배는 기지 hp<=0.
- `state.wave` 의미: prep=다음 웨이브, combat=현재, victory/defeat=마지막 웨이브.
- 타워/방어 인원/능력/절단/유도장 수치와 규칙은 SPEC 4~10절 및 `config.ts` 기준.

### 2.3 `save.ts` 계약
```ts
export const SAVE_KEY = 'zdefence.save.v1';
export const META_KEY = 'zdefence.meta.v1';
export const SETTINGS_KEY = 'zdefence.settings.v1';
export interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; }
export function isValidRunSave(value: unknown): value is RunSaveV1;
export function loadRunSave(storage?: StorageLike): RunSaveV1 | null;   // 손상/버전 불일치 시 null
export function writeRunSave(save: RunSaveV1, storage?: StorageLike): boolean;
export function clearRunSave(storage?: StorageLike): void;
export function loadMeta(storage?: StorageLike): MetaData;             // 기본값 병합/검증
export function writeMeta(meta: MetaData, storage?: StorageLike): boolean;
export function loadSettings(storage?: StorageLike): Settings;         // 기본값 병합, volume 0..1 clamp
export function writeSettings(settings: Settings, storage?: StorageLike): boolean;
```
`storage` 생략 시 `window.localStorage`를 try/catch로 얻어 사용(없거나 예외면 안전 폴백). `writeRunSave`는 `version:1` 보장. `RunSaveV1` 필드는 `types.ts` 참조(전투 중 상태 저장 금지).

---

## 3. 캐릭터 구현팀 계약 (`src/render/characters.ts`)

```ts
export interface CharacterDrawContext {
  ctx: CanvasRenderingContext2D;             // 메인 캔버스 (CSS px 좌표계)
  glowCtx: CanvasRenderingContext2D | null;  // 저해상도 글로우 레이어. ctx와 동일한 CSS px 좌표계로 미리 transform 되어 있음.
  time: number;                              // 초 (실시간/게임 시간; 루프에서 전달)
  dt: number;                                // 이전 프레임과의 초 차이 (clamp 0.05)
  project: (x: number, y: number, z?: number) => { x: number; y: number }; // 타일 → CSS px. z는 위쪽 높이(px)
  tilePx: number;                            // 지면 1타일당 대략 CSS px (선 굵기/크기 스케일용)
  reducedMotion: boolean;
}

export class CharacterRenderer {
  constructor();
  reset(): void; // 새 런/전장 리셋: 내부 애니메이션 상태 제거
  handleEvents(events: readonly GameEvent[]): void; // 피격/절단/사망/포효/비명 등 시각 반응 큐
  sync(state: Readonly<GameState>, time: number, dt: number): void; // 프레임당 1회: 사라진 개체 정리, 상태 갱신
  drawEnemy(cmd: CharacterDrawContext, enemy: Enemy, state: Readonly<GameState>): void; // 적 1명 (발밑 기준점에 그림)
  drawDefender(cmd: CharacterDrawContext, slot: number, anchor: Vec2, aimPoint: Vec2 | null, fireFlash: number): void; // 생존자 1명
}
```
- World 렌더러가 `CharacterRenderer`를 import해 사용한다. `CharacterRenderer`는 지형·구조물·혈흔 데칼·시체/절단 파편 물리·발사체를 그리지 않는다(단, 살아있는 개체의 접지 그림자와 열기 헤일로는 그림). 
- `drawEnemy`는 `enemy.x, enemy.y`를 `cmd.project`로 변환해 그리고, 크기·비율은 `enemy.radius`, `type`, `bossPhase`, `limbs`, `limbIntegrity`, `moveState`, `attackBarricadeId`, `stunTimer`, `slowTimer`, `hasteTimer`, `enraged`, `hitFlash`, `burning`, `variant`를 활용한다. 필요한 경우 `state.barricades`에서 공격 대상 위치를 찾는다.
- `drawDefender`는 `anchor`(연속 타일 좌표)에 생존자 실루엣을 그리고, `aimPoint` 방향으로 조준, `fireFlash`(0..1)로 총구 반동/섬광을 표현한다. World가 `defenderShot` 이벤트로 슬롯별 `fireFlash`를 감소시켜 전달한다.
- `glowCtx`에는 블룸용 굵은 흰색 형체(또는 밝은 실루엣)를 그린다. `glowCtx`가 null일 수 있으니 가드. 그리기 후 `ctx`/`glowCtx`의 transform/alpha/lineCap 등 상태를 원복하거나 `save()/restore()`를 사용한다.
- 성능: 개체당 8~12관절, 프레임별 Path2D/객체 대량 할당 최소화, 파편/시체는 World FX가 담당. 동시 80개체에서 60fps를 목표로 가볍게 유지.
- 테스트(`tests/characters/**`): 리그/포즈 계산(예: 사지 상태에 따른 포즈 상태 결정, 절단 후 기어오기 상태, 보스 단계)을 순수 함수로 분리해 단위 테스트. Canvas 의존 로직은 순수 계산과 분리.

---

## 4. 월드/열영상 렌더팀 계약 (`src/render/**`, 캐릭터 파일 제외)

```ts
export class GameRenderer {
  constructor(canvas: HTMLCanvasElement);
  reset(state: Readonly<GameState>): void;          // 새 런/복원: 지형 캐시·데칼·FX·캐릭터 상태 초기화
  handleEvents(events: readonly GameEvent[]): void; // FX/데칼/흔들림/캐릭터 반응 전달
  render(state: Readonly<GameState>, overlay: RenderOverlay, timeSec: number, dtSec: number): void;
  pickCell(clientX: number, clientY: number): CellCoord | null; // 캔버스 클라이언트 좌표 → 정수 격자 칸(보드 안일 때)
  pickWorld(clientX: number, clientY: number): Vec2 | null;     // 클라이언트 좌표 → 연속 타일 좌표(기울어진 지면 역변환)
  dispose(): void;
}
```
- `canvas`는 CSS로 화면을 채우며 `ResizeObserver`로 크기 변화를 감지, DPR은 최대 2. `clientX/Y`는 `canvas.getBoundingClientRect()` 기준으로 변환.
- 상단 HUD(약 64px)·하단 독(약 106px)을 침범하지 않도록 전장(보드)을 안전 영역에 맞춰 스케일/센터링. 1280×720~1920×1080에서 전체 보드·기지·진입로가 보여야 함.
- 지형은 `src/game/map.ts`의 `TILE_MAP`/`getTileKind`, `config.ts`의 `GRID_W/GRID_H/BASE_CENTER/DEFENDER_ANCHORS/TOWER_PADS`를 사용해 동적으로 그림(하드코딩 금지). 
- 렌더 순서(권장): 배경/지형 캐시 → 바닥 데칼(혈흔·스코치·기어 자국) → 오버레이 하이라이트/경로/사거리 → 깊이 정렬된 구조물·기지·적·생존자(캐릭터팀 `CharacterRenderer`) → 발사체/잔열 지대 → 상위 FX → 글로우 버퍼 합성(블룸) → 열영상 후처리(그레인/스캔라인/비네트/카메라 눈금) → 흔들림. 
- `CharacterRenderer` 사용: import 후 `reset`, `handleEvents`, `sync(state,timeSec,dtSec)`를 프레임마다 호출, 각 적은 깊이 정렬 순서에 맞춰 `drawEnemy(ctx, enemy, state)`, 생존자는 기지 앞 `DEFENDER_ANCHORS` 슬롯 0..(2+survivors 레벨)에 `drawDefender(ctx, slot, anchor, aimPoint, fireFlash)`로 그림. 캐릭터팀 파일이 아직 없을 때만 계약 시그니처의 임시 스텁을 둘 수 있음(최종 제출 전 실제 파일과 연결 확인).
- `RenderOverlay` 활용: `validCells` 강조, `pathPreview.routes` 점선 + `breachCells` 표식, `activeTool`에 따른 유령 바리게이트/포탑·사거리 원, `selected` 객체 강조와 사거리, `activeAbility==='flare'`일 때 `pointerWorld` 중심 반경 2.3 원, `effects`(grain/shake/reducedMotion). 정비/전투 phase에 맞게 표시.
- **바리게이트 4단계**: 단계별 외형이 명확히 달라야 함(철판·타이어·철조망 → 판자 보강·용접 → 철골·콘크리트 → 방호벽·경고등). 내구도 비율에 따른 균열/파손, 피격 흔들림/파편, 파괴 붕괴.
- **포탑 Lv1~4**: 유형·레벨별 외형 진화(권총: 감시탑/감시등→강화 방패→장총·대형 서치라이트, 기관총: 탄약통→제압→쌍열 포신, 유탄: 포신→개량→자동장전→대형 발사관). 포신 각도는 `tower.angle`을 지면 투영해 반영. 사격은 `shot`/`grenadeLaunched` 이벤트와 `projectiles`/`heatZones` 상태로 표현.
- **기지**: `BASE_CENTER` 부근에 지하 대피소/방호선, `base.levels`에 따라 외형 강화(방호 공사=모래주머니·철판·방호벽, 무기고=무기 거치대·탄약, 생존자 조직=사격선 확장). 기지 내구도 비율에 따른 손상 표현.
- **FX**: `handleEvents`에서 총구 섬광/예광탄, 유탄 폭발(백색 섬광·충격파·파편·스코치), 잔열 지대 발광, 절단 파편(사지별 물리 튕김·열기 소멸), 혈흔/비산(채도 낮은 적갈색, 개수 상한·페이드), 사망 잔상, 바리게이트 파편/분진, 건설/강화 섬광, 보스 단계 충격파, 기지 피격 섬광. 폭발/보스/기지 피격 시 `effects.shake`일 때만 화면 흔들림.
- **기어오는 개체 혈흔 자국**: 렌더 프레임에서 다리를 모두 잃고 이동 중인 적 위치에 저채도 적갈색 데칼을 주기적으로 스탬프(오프스크린 데칼 레이어). 개수/수명 상한.
- 카메라 HUD(캔버스 내): 모서리 브래킷, `REC` 점, 시각, 온도 눈금, `CAM-02` 등 미세 표식. DOM HUD와 겹치지 않게 여백 고려.

---

## 5. UI/UX팀 계약 (`index.html`, `src/styles.css`, `src/ui/**`)

### 5.1 DOM/레이아웃
- `index.html`은 다음을 유지한다: `<div id="app">` 안에 `<canvas id="game-canvas">`, `<div id="ui-root">`, `<script type="module" src="/src/main.ts">`, `lang="ko"`, viewport meta, title. `src/styles.css`를 import하는 것은 `main.ts`(통합팀) 또는 UI 모듈 중 한 곳 — UI는 `src/ui/hud.ts`에서 `import '../styles.css'`를 수행한다.
- `#ui-root`와 HUD 컨테이너는 기본 `pointer-events: none`, 실제 버튼/패널/모달만 `pointer-events: auto`. 캔버스 클릭이 HUD 빈 영역에서 막히지 않아야 한다.
- 상단 바·하단 독은 각각 대략 64px, 104~116px 높이(1920에서도 과도하게 커지지 않게). 전장은 그 사이에 렌더링된다.

### 5.2 `src/ui/types.ts` (UI팀이 export; 통합팀이 사용)
```ts
export type ModalId = 'settings' | 'help' | 'pause' | 'confirmNew' | 'confirmQuit' | null;
export interface UiState {
  screen: 'title' | 'playing';
  paused: boolean;
  speed: 1 | 2;
  activeTool: ToolId | null;
  activeAbility: AbilityId | null;            // 'flare' = 대상 지정 중
  selected: { kind: 'barricade' | 'tower'; id: number } | null;
  basePanelOpen: boolean;
  modal: ModalId;
  hasSave: boolean;
  settings: Settings;
  meta: MetaData;
  tutorialVisible: boolean;
}
export type UIAction =
  | { type: 'continue' }
  | { type: 'newGame' }
  | { type: 'confirmNewGame' }
  | { type: 'toTitle' }
  | { type: 'startWave' }
  | { type: 'setSpeed'; speed: 1 | 2 }
  | { type: 'selectTool'; tool: ToolId | null }
  | { type: 'selectBase' }
  | { type: 'selectAbility'; ability: AbilityId | null }
  | { type: 'upgradeSelected' }
  | { type: 'sellSelected' }
  | { type: 'repairAll' }
  | { type: 'upgradeBase'; track: BaseTrack }
  | { type: 'openModal'; modal: Exclude<ModalId, null> }
  | { type: 'closeModal' }
  | { type: 'updateSetting'; patch: Partial<Settings> }
  | { type: 'restartRun' }
  | { type: 'continueEndless' }
  | { type: 'dismissTutorial' };
```
- `selectAbility` 의미: `'flare'` → App가 대상 지정 모드 시작. `'overdrive'` → App가 즉시 발동 시도(성공/실패 토스트). `null` → 대상 지정 취소.
- `closeModal`이 pause 모달이면 재개, confirmNew/confirmQuit면 취소. `openModal('pause')`는 App이 일시정지+모달 표시. `newGame`은 타이틀의 새 게임 버튼: App이 세이브 유무에 따라 확인 모달(`confirmNew`)을 띄우거나 즉시 시작.
- `restartRun`(패배 오버레이 "다시 시작")/`continueEndless`(승리 오버레이)는 App이 처리.
- UI팀은 필요 시 액션을 추가할 수 있으나 위 유니온을 제거/이름 변경하지 말고, 변경 사항을 산출물 보고에 적는다.

### 5.3 `src/ui/hud.ts`
```ts
export interface HudCallbacks { onAction(action: UIAction): void; }
export class Hud {
  constructor(root: HTMLElement, callbacks: HudCallbacks);
  update(state: Readonly<GameState>, ui: Readonly<UiState>): void; // 매 프레임 호출되어도 가볍게(전체 재생성 금지)
  handleEvents(events: readonly GameEvent[]): void;                 // 웨이브 배너/토스트/결과 요약 등
  showToast(message: string, tone?: 'info' | 'error' | 'success'): void;
  destroy(): void;
}
```
- 정적 UI 골격은 생성 시 만들고, `update`에서는 텍스트/클래스/속성/표시 상태만 갱신한다. 슬라이더 드래그 등 입력 중 DOM 교체 금지. 
- 표시 내용은 SPEC 12절 참조: 타이틀, 상단 바(웨이브/단계, 웨이브 정보/진행, 잔해, 방호선, 최고 기록, 일시정지·설정), 하단 독(정비 도구 5종 + 웨이브 시작, 선택 카드, 기지 강화 패널, 전체 보수, 전투 능력·배속·일시정지, 튜토리얼 힌트), 모달(설정/조작법/일시정지/새 게임 확인/타이틀 확인), 승리/패배 오버레이(통계), 웨이브 배너, 토스트.
- 비용·효과 표시는 `config.ts`와 현재 state에서 계산. 선택된 바리게이트/포탑의 다음 강화 이름·효과·비용, 판매 환급액(`floor(totalInvested*0.5)`), 최대 레벨/잠김 사유, 쿨다운, 잔해 부족 비활성화 등을 정확히 표시.
- 모달 열림 시 `aria-modal`, 포커스 이동/복원(가능 범위), `Esc`는 App이 처리(모달 닫기/도구 취소). UI 버튼은 `type="button"`.
- 스타일은 SPEC 2·12절의 thermal HUD 무드. 1280×720과 1920×1080에서 겹침/넘침 없이. 텍스트는 한국어, 숫자는 `font-variant-numeric: tabular-nums`.

---

## 6. 음향팀 계약 (`src/audio/audio.ts`)

```ts
export type UiSound = 'click' | 'select' | 'error' | 'confirm';
export class AudioEngine {
  constructor();
  /** 첫 사용자 제스처에서 호출. AudioContext 생성/재개. 실패해도 예외를 밖으로 던지지 않는다. */
  unlock(): Promise<void>;
  setSettings(settings: Readonly<Settings>): void; // 볼륨/음소거 즉시 반영(안전)
  handleEvents(events: readonly GameEvent[]): void; // SFX 트리거. unlock 전/미지원 환경에서도 무해.
  update(phase: GamePhase, coreRatio: number, bossActive: boolean, dt: number): void; // 앰비언스/심박/보스 긴장감 갱신
  playUi(kind: UiSound): void;
  dispose(): void;
}
```
- WebAudio 합성만 사용(외부 파일 없음). 마스터 게인 + 리미터/컴프레서 권장. 기관총 연사 등 고빈도 이벤트는 스로틀(예: 40~70ms)로 귀/CPU 보호. 동시 보이스 상한.
- 타이틀/정비/전투/보스/저체력 앰비언스 전환은 `update`에서 부드럽게. `victory`/`defeat` phase에서 앰비언스를 정리하고 스팅어는 이벤트로 재생.
- `tests/audio/**`: 오디오 없이도 이벤트 처리/설정 적용이 예외 없이 동작하는지(모킹/가드) 확인.

---

## 7. 통합/QA팀 계약 (2차 단계)

- `src/main.ts`: `#app` 부트스트랩. `#game-canvas`, `#ui-root`를 찾아 연결. HMR/중복 초기화 가드.
- `src/app.ts`: `App` 클래스/함수.
  - 구성: `GameRenderer(canvas)`, `Hud(uiRoot, { onAction })`, `AudioEngine`, 저장 함수들. 타이틀 배경용 `Game.newGame()` 인스턴스 + `screen`/`UiState`.
  - 루프: `requestAnimationFrame`; dt clamp(≤0.05). `screen==='playing'`이고 `!paused`일 때 accumulator로 고정 `1/60` 스텝 × speed(1 또는 2)만큼 `game.update(step)`. 타이틀에서는 시뮬레이션 정지(배경 렌더만). 프레임마다 이벤트를 **한 번만** drain해서 renderer/audio/hud에 순서대로 전달. `renderer.render(game.state, overlay, timeSec, dt)` 매 프레임. `audio.update(phase, coreHp/maxHp, bossActive, dt)` 매 프레임. `hud.update(game.state, uiState)` 매 프레임(또는 변경 시).
  - 입력: 캔버스 `pointerdown`/`pointermove`/`contextmenu`; `pickCell`/`pickWorld` 사용. 도구 선택 중 유효 칸 클릭 → `placeBarricade`/`buildTower`; 설치된 바리게이트/포탑 클릭 → 선택; 기지 클릭 → 기지 패널; 빈 곳 → 선택 해제. `activeAbility==='flare'`에서 클릭 → `useAbility('flare', world)`. 우클릭 → 도구/능력/선택 취소. 
  - 키보드: Enter(웨이브 시작), Space(일시정지 토글, 모달/타이틀에서는 기본 동작), F(배속), Q(섬광탄 대상 지정), E(집중 포화), 1~4(도구), 5(기지), Esc(모달 닫기→대상 지정/도구 취소→일시정지). 입력 필드/모달 열림 시 캔버스 단축키 무시.
  - 저장/메타: 액션 성공 후 prep이면 autosave. `waveClear` 후 prep 복귀 시 autosave. 새 게임: 런 세이브 삭제 후 `Game.newGame()`, renderer.reset, ui 초기화, autosave. 계속하기: `loadRunSave` → `Game.fromSave`. victory: `clears+1`, `bestWave=max(...)`, 메타 저장, 런 세이브 삭제(잔존 모드 계속 시 `continueEndless` 후 새 런 세이브). defeat: `bestWave` 갱신, 메타 저장, 런 세이브 삭제. 설정 변경 시 저장 + `audio.setSettings` + overlay.effects 반영. 첫 웨이브 시작/튜토리얼 닫기 시 `tutorialSeen=true`.
  - 오버레이 구성: `activeTool`, `activeAbility`, `hoverCell`(pointermove 픽셀), `pointerWorld`, `selected`, `validCells = game.getValidCells(activeTool)`(변경 시 캐시), `pathPreview = game.getPathPreview(hoverCell가 바리게이트 설치 가능할 때 그 칸)`(prep에서만; 캐시), `showPathPreview`, `effects`. 
  - `audio.unlock()`은 첫 pointerdown/keydown에서 1회 호출. `audio.playUi`를 액션/토스트에 연결(가능).
- `.github/workflows/deploy.yml`, `README.md`, `tests/integration/**`/`tests/e2e/**`.
- 최종 QA: `npm.cmd run typecheck`, `npm.cmd test`, `npm.cmd run build`, 실제 브라우저 스모크(타이틀→새 게임→설치→웨이브→저장→새로고침 계속→승리/패배→잔존 모드), 콘솔 에러 0, 1280×720/1920×1080 스크린샷 확인, 배포 하위 경로 확인.

---

## 8. 이벤트 소비 요약
- 시뮬레이션은 `GameEvent`를 큐에 쌓고, 통합 App이 프레임당 한 번 `drainEvents()`로 꺼내 renderer/audio/hud에 전달한다.
- 렌더러(FX/캐릭터)와 오디오는 **모르는 이벤트 타입을 무시**해야 하며, 이벤트가 하나도 없는 프레임에도 정상 동작해야 한다.
- 이벤트의 좌표는 모두 연속 타일 좌표계다. World 렌더러가 projection으로 화면 좌표로 변환한다.
- `types.ts`의 이벤트 필드는 변경하지 않는다. 추가 정보가 필요하면 상태(state)나 기존 필드를 활용한다.

## 9. 보고 형식 (모든 팀 매니저 → 메인)
25줄 이내:
1. 완료/미완료 상태와 핵심 결과 3~6줄
2. 생성/수정한 파일 목록
3. 실행한 검증 명령과 결과(통과/실패 개수)
4. 남은 이슈·계약 변경·다른 팀에 전달할 사항(있으면)
장황한 코드/로그 붙여넣기 금지.
