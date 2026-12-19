import { must, setHidden, setText } from './dom';
import { deriveTelemetry, type TelemetryValues } from './telemetryModel';
import type { GameState } from '../game/types';
import type { UiState } from './types';

const MARKUP = `
  <div class="telemetry__block telemetry__block--tl">
    <div class="telemetry__row"><span class="telemetry__k">NAV</span><span class="telemetry__v" id="tm-nav">HOLD</span></div>
    <div class="telemetry__row"><span class="telemetry__k">PT</span><span class="telemetry__v" id="tm-pt">WG-00</span></div>
    <div class="telemetry__row"><span class="telemetry__k">FOV</span><span class="telemetry__v" id="tm-fov">56.0°</span></div>
  </div>
  <div class="telemetry__block telemetry__block--lm">
    <span class="telemetry__bracket" aria-hidden="true"></span>
    <span class="telemetry__boxed" id="tm-rng">[RNG --.-]</span>
  </div>
  <div class="telemetry__block telemetry__block--tr">
    <div class="telemetry__row"><span class="telemetry__k">TIME</span><span class="telemetry__v" id="tm-time">00:00:00</span></div>
    <div class="telemetry__row"><span class="telemetry__k">IR</span><span class="telemetry__v" id="tm-temp">18.0°C</span></div>
    <div class="telemetry__row"><span class="telemetry__k">CAM</span><span class="telemetry__v" id="tm-cam">02 // STBY</span></div>
  </div>
  <div class="telemetry__block telemetry__block--rm">
    <div class="telemetry__row telemetry__row--navpct"><span class="telemetry__k">NAV</span><span class="telemetry__boxed telemetry__boxed--red" id="tm-navpct">[100]</span></div>
    <div class="telemetry__ladder" id="tm-ladder" aria-hidden="true"><span class="telemetry__ladder-marker"></span></div>
  </div>
  <div class="telemetry__block telemetry__block--bl">
    <div class="telemetry__title">METRICS</div>
    <div class="telemetry__row"><span class="telemetry__k">SPD</span><span class="telemetry__v" id="tm-spd">1.0X</span></div>
    <div class="telemetry__row"><span class="telemetry__k">ALT</span><span class="telemetry__v" id="tm-alt">0</span></div>
    <div class="telemetry__row"><span class="telemetry__k">DEST</span><span class="telemetry__v" id="tm-dest">0T</span></div>
    <div class="telemetry__row"><span class="telemetry__k">CTRL</span><span class="telemetry__v" id="tm-ctrl">PREP</span></div>
    <div class="telemetry__row"><span class="telemetry__k">STAB</span><span class="telemetry__v" id="tm-stab">100%</span></div>
  </div>
  <div class="telemetry__block telemetry__block--br">
    <div class="telemetry__title">DRONE POD</div>
    <div class="telemetry__row"><span class="telemetry__k">LAT</span><span class="telemetry__v" id="tm-lat">WG-00C</span></div>
    <div class="telemetry__row"><span class="telemetry__k">LON</span><span class="telemetry__v" id="tm-lon">0/0</span></div>
    <div class="telemetry__row"><span class="telemetry__k">DP</span><span class="telemetry__v" id="tm-dp">100/100</span></div>
  </div>
`;

/**
 * Decorative pod-feed telemetry overlay. Purely presentational: `aria-hidden`,
 * `pointer-events:none`, values derived from live game state. The skeleton is
 * built once and only changed text/attributes are written per frame.
 */
export class Telemetry {
  readonly el: HTMLElement;
  private readonly refs: Record<Exclude<keyof TelemetryValues, 'navLevel'> | 'ladder', HTMLElement>;
  private lastLevel = -1;

  constructor() {
    const el = document.createElement('div');
    el.className = 'telemetry';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = MARKUP;
    this.el = el;
    this.refs = {
      nav: must(el, '#tm-nav'),
      pt: must(el, '#tm-pt'),
      fov: must(el, '#tm-fov'),
      rng: must(el, '#tm-rng'),
      time: must(el, '#tm-time'),
      temp: must(el, '#tm-temp'),
      cam: must(el, '#tm-cam'),
      navPct: must(el, '#tm-navpct'),
      spd: must(el, '#tm-spd'),
      alt: must(el, '#tm-alt'),
      dest: must(el, '#tm-dest'),
      ctrl: must(el, '#tm-ctrl'),
      stab: must(el, '#tm-stab'),
      lat: must(el, '#tm-lat'),
      lon: must(el, '#tm-lon'),
      dp: must(el, '#tm-dp'),
      ladder: must(el, '#tm-ladder'),
    };
  }

  update(state: Readonly<GameState>, ui: Readonly<UiState>): void {
    const hide =
      ui.modal !== null ||
      (ui.screen === 'playing' && (state.phase === 'victory' || state.phase === 'defeat'));
    setHidden(this.el, hide);
    if (hide) return;
    this.set(deriveTelemetry(state, ui));
  }

  private set(values: TelemetryValues): void {
    setText(this.refs.nav, values.nav);
    setText(this.refs.pt, values.pt);
    setText(this.refs.fov, values.fov);
    setText(this.refs.rng, values.rng);
    setText(this.refs.time, values.time);
    setText(this.refs.temp, values.temp);
    setText(this.refs.cam, values.cam);
    setText(this.refs.navPct, values.navPct);
    setText(this.refs.spd, values.spd);
    setText(this.refs.alt, values.alt);
    setText(this.refs.dest, values.dest);
    setText(this.refs.ctrl, values.ctrl);
    setText(this.refs.stab, values.stab);
    setText(this.refs.lat, values.lat);
    setText(this.refs.lon, values.lon);
    setText(this.refs.dp, values.dp);
    if (values.navLevel !== this.lastLevel) {
      this.lastLevel = values.navLevel;
      this.refs.ladder.style.setProperty('--marker-top', `${((1 - values.navLevel) * 100).toFixed(1)}%`);
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
