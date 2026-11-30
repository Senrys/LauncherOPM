'use strict';

/**
 * Fenêtre principale du launcher.
 *
 * La maquette dessine sa propre barre de titre : la fenêtre est donc sans cadre
 * sur toutes les plateformes (`frame: false`), et ses boutons Réduire, Agrandir
 * et Fermer sont ceux de l'interface.
 *
 * Deux modes :
 *
 *   - **compact** : la fenêtre EST le launcher, 1280 × 764 (minimum
 *     1100 × 700, docs/UI-SPEC.md § 1.8), redimensionnable par ses bords.
 *
 *   - **ouvert** : la fenêtre est TRANSPARENTE et plus grande que le launcher.
 *     Le launcher est dessiné au milieu, et la marge autour accueille le décor
 *     de Xenodys — cubes, circuits, éclats — et Xenodys elle-même, qui déborde
 *     du cadre. Les clics sur la marge vide traversent jusqu'au bureau
 *     (`setIgnoreMouseEvents`, piloté par le renderer). Une fenêtre
 *     transparente ne se redimensionne pas par ses bords : le launcher dessine
 *     sa propre poignée, et « Agrandir » est géré ici.
 *
 * Le mode ouvert est le choix par défaut (réglage `launcher.window_open`), sauf
 * là où il ne peut pas bien fonctionner : sous Linux (transparence et clics
 * traversants dépendent du gestionnaire de fenêtres), et sur un écran trop
 * petit pour le cadre et sa marge. On retombe alors sur le mode compact, sans
 * toucher au réglage.
 */

const { app, BrowserWindow, screen } = require('electron');
const fs = require('fs');
const path = require('path');

const logger = require('../main/services/logger');

/** Dimensions issues de la maquette : la taille « 100 % » du launcher. */
const WIDTH = 1280;
const HEIGHT = 764;
const MIN_WIDTH = 1100;
const MIN_HEIGHT = 700;

/** Couleur peinte avant le premier rendu : la coque sombre du launcher (--abyss). */
const BACKGROUND = '#050D0C';

/**
 * Marge autour du launcher en mode ouvert, en pixels de la maquette : idéale,
 * et minimale en deçà de laquelle on préfère le mode compact. À droite, la plus
 * large : c'est là que se tient Xenodys, à cheval sur le bord du cadre.
 */
const MARGIN_IDEAL = Object.freeze({ top: 72, right: 440, bottom: 56, left: 96 });
const MARGIN_MIN = Object.freeze({ top: 28, right: 200, bottom: 28, left: 40 });

/*
 * L'échelle. La page garde toujours la mise en page de la maquette (le cadre,
 * sa marge, la place de Xenodys, en pixels CSS) ; c'est le zoom de Chromium
 * qui l'agrandit d'un bloc — textes, images, rendus 3D (le rapport de pixels
 * suit le zoom : rien ne devient flou). Sur un grand écran, le launcher grandit
 * avec lui au lieu de s'y perdre ; tout garde ses proportions.
 *
 *   échelle = automatique (selon l'écran) × choix du joueur
 *
 * Le choix du joueur (`launcher.ui_scale`, 1 = automatique) vient du réglage
 * « Taille de l'interface », ou du redimensionnement par les bords du cadre.
 */
/** Part de la zone de travail que le launcher (décor compris) occupe au plus, d'office. */
const FILL = 0.96;
const SCALE_MIN = 0.7;
const SCALE_MAX = 3;
/** Bornes du choix du joueur (relatif à l'automatique). */
const USER_MIN = 0.5;
const USER_MAX = 2.5;

/** Mise en page de la fenêtre courante (pixels CSS) : cadre et marge. Fixe pour sa durée de vie. */
let layout = { frame: { width: WIDTH, height: HEIGHT }, margin: { ...MARGIN_IDEAL } };
/** Marge de la fenêtre courante (mode ouvert), pixels CSS. */
let margin = layout.margin;
/** Échelle courante (facteur de zoom) et échelle automatique de l'écran courant. */
let scale = 1;
let baseScale = 1;
/** Écran où se tient le launcher (identifiant d'Electron). */
let displayId = null;

/** Mode retenu pour la fenêtre courante : 'ouvert' | 'compact'. */
let mode = 'compact';

/** Avant « Agrandir », en mode ouvert : bornes et échelle à rendre. */
let restoreBounds = null;
let restoreScale = 1;

/** Canal d'information du renderer sur l'état maximisé (docs/IPC.md). */
const MAXIMIZE_CHANNEL = 'window:maximized';
/** Canal de l'échelle courante (docs/IPC.md). */
const SCALE_CHANNEL = 'window:scale';

/** Ouverture automatique des outils de développement (`npm run dev`). */
const DEV_TOOLS = process.env.DEV_TOOL === 'open';

/** @type {BrowserWindow|null} */
let win = null;
/** Les événements d'écran ne sont écoutés qu'une fois, pour toutes les fenêtres. */
let screenWatched = false;

/** Icône de la fenêtre selon la plateforme. */
function iconPath() {
  const images = path.join(__dirname, '..', 'assets', 'images');
  if (process.platform === 'win32') return path.join(images, 'icon.ico');
  if (process.platform === 'darwin') return path.join(images, 'icon.icns');
  return path.join(images, 'icon.png');
}

const four = (n) => Math.floor(n / 4) * 4;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Taille totale (cadre + marge) d'une mise en page, en pixels CSS. */
function totalOf(l = layout) {
  return {
    width: l.frame.width + l.margin.left + l.margin.right,
    height: l.frame.height + l.margin.top + l.margin.bottom,
  };
}

/* ------------------------------------------------------- mémoire de la fenêtre */

/*
 * La place du launcher d'une ouverture à l'autre (`window-state.json`, à côté
 * de la configuration) : en mode ouvert, le coin haut-gauche du cadre à
 * l'écran ; en mode compact, les bornes de la fenêtre. La taille, elle, suit
 * l'échelle (mode ouvert) : elle n'est pas retenue en pixels, un autre écran
 * n'aurait pas la même.
 */
function stateFile() {
  try {
    return path.join(require('../main/services/paths').userDir, 'window-state.json');
  } catch {
    return null;
  }
}

function readState() {
  const file = stateFile();
  if (!file) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

let stateTimer = null;
function saveState(now = false) {
  clearTimeout(stateTimer);
  const write = () => {
    const live = getWindow();
    const file = stateFile();
    if (!live || !file || coverBounds || live.isMinimized()) return;
    const state = readState();
    const b = restoreBounds ?? live.getBounds();
    if (mode === 'ouvert') {
      const s = restoreBounds ? restoreScale : scale;
      state.ouvert = { x: Math.round(b.x + margin.left * s), y: Math.round(b.y + margin.top * s) };
    } else if (!live.isMaximized()) {
      state.compact = { x: b.x, y: b.y, width: b.width, height: b.height };
    }
    try {
      fs.writeFileSync(file, JSON.stringify(state));
    } catch (err) {
      logger.warn(`Place de la fenêtre non retenue (${err.message}).`);
    }
  };
  if (now) write();
  else stateTimer = setTimeout(write, 400);
}

/** Le choix du joueur (`launcher.ui_scale`), 1 si automatique. */
function userScale() {
  try {
    const value = require('../main/services/store').getConfig().launcher.ui_scale;
    return typeof value === 'number' && value > 0 ? clamp(value, USER_MIN, USER_MAX) : 1;
  } catch {
    return 1;
  }
}

/** Le choix du joueur, retenu dans la configuration (`null` : automatique). */
function storeUserScale(value) {
  try {
    const store = require('../main/services/store');
    store.setConfig({ launcher: { ui_scale: value === null ? null : Math.round(clamp(value, USER_MIN, USER_MAX) * 100) / 100 } });
  } catch (err) {
    logger.warn(`Taille de l'interface non retenue (${err.message}).`);
  }
}

/* ----------------------------------------------------------------- écrans */

/**
 * Développement seulement : `OPM_DEBUG_SCREEN=2560x1400` fait croire que la zone
 * de travail de l'écran a cette taille, pour voir le launcher d'un autre écran
 * sans l'avoir sous la main. Jamais dans le launcher installé.
 */
const DEBUG_SCREEN = !app.isPackaged && /^(\d{3,5})x(\d{3,5})$/.exec(process.env.OPM_DEBUG_SCREEN ?? '');

/** La zone de travail d'un écran (hors barre des tâches, Dock). */
function workOf(display) {
  const a = display.workArea;
  return DEBUG_SCREEN ? { x: a.x, y: a.y, width: Number(DEBUG_SCREEN[1]), height: Number(DEBUG_SCREEN[2]) } : a;
}

/** Un rectangle déborde-t-il assez sur cet écran pour qu'on l'y retrouve ? */
function visibleOn(rect, display) {
  const a = workOf(display);
  const w = Math.min(rect.x + rect.width, a.x + a.width) - Math.max(rect.x, a.x);
  const h = Math.min(rect.y + rect.height, a.y + a.height) - Math.max(rect.y, a.y);
  return w >= Math.min(160, rect.width) && h >= Math.min(80, rect.height);
}

/**
 * L'écran où ouvrir le launcher : celui où il était (s'il est toujours là),
 * sinon celui de la souris — pas toujours l'écran principal.
 */
function pickDisplay(rect) {
  if (rect) {
    const d = screen.getDisplayMatching(rect);
    if (d && visibleOn(rect, d)) return d;
  }
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

/**
 * L'échelle automatique d'une mise en page sur un écran : qu'elle remplisse au
 * plus FILL de la zone de travail. Une mise en page resserrée (petit écran)
 * est taillée pour l'écran à l'échelle 1 : elle y reste.
 */
function autoScale(display, l = layout) {
  if (l.tight) return Math.min(1, fitScale(display, l));
  const t = totalOf(l);
  const a = workOf(display);
  const s = Math.min((a.width * FILL) / t.width, (a.height * FILL) / t.height);
  return clamp(Math.floor(s * 20) / 20, SCALE_MIN, SCALE_MAX);
}

/** La plus grande échelle qui tient dans la zone de travail de l'écran. */
function fitScale(display, l = layout) {
  const t = totalOf(l);
  const a = workOf(display);
  return Math.min(a.width / t.width, a.height / t.height);
}

/** Échelle bornée : jamais plus grande que l'écran. */
function clampScale(s, display) {
  const fit = fitScale(display);
  return clamp(s, Math.min(SCALE_MIN, fit), Math.min(SCALE_MAX, fit));
}

/**
 * Choisit le mode et la mise en page pour un écran.
 *
 * Sur un écran assez grand pour la maquette (échelle automatique ≥ 1), la
 * mise en page est toujours celle de la maquette, agrandie au besoin. Sur un
 * plus petit, la marge puis le cadre se resserrent (à l'échelle 1), jusqu'au
 * mode compact si même cela ne tient pas.
 *
 * @param {boolean} wantsOpen  préférence de l'utilisateur
 * @param {Electron.Display} display
 */
function decideLayout(wantsOpen, display) {
  const compact = (reason) => ({ mode: 'compact', frame: { width: WIDTH, height: HEIGHT }, margin: null, reason });
  if (!wantsOpen) return compact('préférence de l’utilisateur');
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return compact('fenêtre transparente non prise en charge sur ce système');
  }

  const ideal = { frame: { width: WIDTH, height: HEIGHT }, margin: { ...MARGIN_IDEAL } };
  const auto = Math.min(
    (workOf(display).width * FILL) / totalOf(ideal).width,
    (workOf(display).height * FILL) / totalOf(ideal).height
  );
  if (auto >= 1) return { mode: 'ouvert', ...ideal, reason: '' };

  const work = workOf(display);
  // Le cadre d'abord (taille idéale si possible), la marge se partage le reste.
  const fit = (total, size, min, a, b) => {
    const frame = Math.max(min, Math.min(size, total - MARGIN_IDEAL[a] - MARGIN_IDEAL[b]));
    const room = total - frame;
    if (room < MARGIN_MIN[a] + MARGIN_MIN[b]) return null;
    const share = MARGIN_IDEAL[a] / (MARGIN_IDEAL[a] + MARGIN_IDEAL[b]);
    let first = Math.min(MARGIN_IDEAL[a], Math.max(MARGIN_MIN[a], Math.round(room * share)));
    let second = Math.min(MARGIN_IDEAL[b], room - first);
    if (second < MARGIN_MIN[b]) {
      second = MARGIN_MIN[b];
      first = room - second;
    }
    return { frame, first, second };
  };

  const h = fit(work.width, WIDTH, MIN_WIDTH, 'right', 'left');
  const v = fit(work.height, HEIGHT, MIN_HEIGHT, 'top', 'bottom');
  if (!h || !v) {
    return compact(`écran trop petit (${work.width} × ${work.height}) pour le cadre et son décor`);
  }
  // Tout en multiples de 4 : la grille du décor pixelisé (components/surround.js)
  // tombe pile sur les bords du cadre.
  h.frame = four(h.frame);
  v.frame = four(v.frame);
  h.second = four(h.second);
  v.first = four(v.first);
  h.first = four(work.width - h.frame - h.second);
  v.second = four(work.height - v.frame - v.first);
  return {
    mode: 'ouvert',
    frame: { width: h.frame, height: v.frame },
    margin: { top: v.first, right: h.first, bottom: v.second, left: h.second },
    tight: true,
    reason: '',
  };
}

/** @returns {'ouvert'|'compact'} le mode de la fenêtre courante */
function windowMode() {
  return mode;
}

/** Le zoom d'une fenêtre compacte : la maquette remplit la fenêtre, proportions gardées. */
function compactZoom(width, height) {
  return clamp(Math.min(width / WIDTH, height / HEIGHT), SCALE_MIN, SCALE_MAX);
}

/** Dit au renderer l'échelle courante (réglages, rendus 3D). */
function announceScale() {
  send(SCALE_CHANNEL, { scale, base: baseScale, user: userScale(), mode });
}

/**
 * Mode ouvert : applique une échelle en gardant un point du cadre immobile à
 * l'écran (`anchor` : en pixels CSS de la page, et sa place à l'écran).
 */
function applyScale(s, anchor) {
  const live = getWindow();
  if (!live || mode !== 'ouvert') return;
  const t = totalOf();
  const width = Math.round(t.width * s);
  const height = Math.round(t.height * s);
  const x = Math.round(anchor.screen.x - anchor.css.x * s);
  const y = Math.round(anchor.screen.y - anchor.css.y * s);
  // Le cadre a une taille fixe en pixels CSS (assets/js/frame.js) : entre les
  // deux appels, la page est seulement rognée ou bordée de vide, jamais remise en page.
  if (s > scale) {
    live.setBounds({ x, y, width, height });
    live.webContents.setZoomFactor(s);
  } else {
    live.webContents.setZoomFactor(s);
    live.setBounds({ x, y, width, height });
  }
  scale = s;
  announceScale();
}

/** Le centre du cadre (pixels CSS, et à l'écran) : le point fixe d'un changement d'échelle. */
function frameCenterAnchor() {
  const b = getWindow().getBounds();
  const css = { x: margin.left + layout.frame.width / 2, y: margin.top + layout.frame.height / 2 };
  return { css, screen: { x: b.x + css.x * scale, y: b.y + css.y * scale } };
}

/** Le cadre ne sort jamais tout à fait de la zone de travail (la marge, transparente, peut déborder). */
function keepFrameVisible(display) {
  const live = getWindow();
  if (!live || mode !== 'ouvert') return;
  const b = live.getBounds();
  const a = workOf(display);
  const fx = b.x + margin.left * scale;
  const fy = b.y + margin.top * scale;
  const fw = layout.frame.width * scale;
  const fh = layout.frame.height * scale;
  const nx = clamp(fx, a.x, Math.max(a.x, a.x + a.width - fw));
  const ny = clamp(fy, a.y, Math.max(a.y, a.y + a.height - fh));
  if (Math.abs(nx - fx) >= 1 || Math.abs(ny - fy) >= 1) {
    live.setPosition(Math.round(b.x + nx - fx), Math.round(b.y + ny - fy));
  }
}

/** L'écran sous le cadre a pu changer (glisser, écran débranché, réglage d'affichage) : l'échelle suit. */
function followDisplay() {
  const live = getWindow();
  if (!live || coverBounds || live.isMinimized()) return;
  if (mode !== 'ouvert') return;
  const b = live.getBounds();
  const frameRect = {
    x: Math.round(b.x + margin.left * scale),
    y: Math.round(b.y + margin.top * scale),
    width: Math.round(layout.frame.width * scale),
    height: Math.round(layout.frame.height * scale),
  };
  const display = screen.getDisplayMatching(frameRect);
  if (!display) return;
  const changed = display.id !== displayId;
  displayId = display.id;
  baseScale = autoScale(display);
  const target = changed ? clampScale(baseScale * userScale(), display) : clampScale(scale, display);
  if (Math.abs(target - scale) > 0.004) applyScale(target, frameCenterAnchor());
  keepFrameVisible(display);
  if (changed) announceScale();
}

/**
 * Le réglage « Taille de l'interface » (ou « Automatique », `null`) : appliqué
 * aussitôt, le cadre garde son centre.
 * @param {number|null} value  relatif à l'échelle automatique
 */
function setUserScale(value) {
  const live = getWindow();
  if (!live) return;
  const u = typeof value === 'number' && value > 0 ? clamp(value, USER_MIN, USER_MAX) : 1;
  const display = screen.getDisplayMatching(live.getBounds());
  restoreBounds = null;
  send(MAXIMIZE_CHANNEL, false);
  if (mode === 'ouvert') {
    baseScale = autoScale(display);
    applyScale(clampScale(baseScale * u, display), frameCenterAnchor());
    keepFrameVisible(display);
  } else {
    if (live.isMaximized()) live.unmaximize();
    const a = workOf(display);
    const width = Math.min(a.width, Math.round(WIDTH * baseScale * u));
    const height = Math.min(a.height, Math.round(HEIGHT * baseScale * u));
    const b = live.getBounds();
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    live.setBounds({
      x: Math.round(clamp(cx - width / 2, a.x, a.x + a.width - width)),
      y: Math.round(clamp(cy - height / 2, a.y, a.y + a.height - height)),
      width,
      height,
    });
  }
  announceScale();
  saveState();
}

/** « Réinitialiser » : taille automatique, au centre de l'écran. */
function resetPlacement() {
  const live = getWindow();
  if (!live) return;
  storeUserScale(null);
  const state = readState();
  delete state.ouvert;
  delete state.compact;
  const file = stateFile();
  try {
    if (file) fs.writeFileSync(file, JSON.stringify(state));
  } catch {
    /* sans conséquence */
  }
  setUserScale(null);
  const display = screen.getDisplayMatching(live.getBounds());
  const a = workOf(display);
  const b = live.getBounds();
  live.setPosition(Math.round(a.x + (a.width - b.width) / 2), Math.round(a.y + (a.height - b.height) / 2));
  saveState();
}

/* -------------------------------------------------------- redimensionnement */

/** Redimensionnement en cours (mode ouvert) : bord saisi, point fixe, minuterie. */
let resizing = null;

/**
 * Début d'un redimensionnement par un bord ou un coin du cadre (mode ouvert).
 * Le launcher garde ses proportions : c'est son échelle qui change, le bord
 * opposé reste en place. Le processus principal suit le curseur, comme pour
 * le déplacement.
 * @param {'n'|'s'|'e'|'w'|'ne'|'nw'|'se'|'sw'} edge
 */
function resizeStart(edge) {
  const live = getWindow();
  if (!live || mode !== 'ouvert' || resizing || coverBounds) return;
  if (!/^(n|s|e|w|ne|nw|se|sw)$/.test(String(edge))) return;
  const sx = edge.includes('e') ? 1 : edge.includes('w') ? -1 : 0;
  const sy = edge.includes('s') ? 1 : edge.includes('n') ? -1 : 0;
  const fw = layout.frame.width;
  const fh = layout.frame.height;
  // Le point fixe : le bord (ou le coin) opposé ; au milieu sur l'axe qu'on ne tire pas.
  const css = {
    x: margin.left + (sx > 0 ? 0 : sx < 0 ? fw : fw / 2),
    y: margin.top + (sy > 0 ? 0 : sy < 0 ? fh : fh / 2),
  };
  const b = live.getBounds();
  const s0 = scale;
  const anchor = { css, screen: { x: b.x + css.x * s0, y: b.y + css.y * s0 } };
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayMatching(b);
  restoreBounds = null;
  send(MAXIMIZE_CHANNEL, false);
  resizing = {
    timer: setInterval(() => {
      if (!getWindow()) return resizeEnd();
      const c = screen.getCursorScreenPoint();
      const byX = s0 + (sx * (c.x - cursor.x)) / fw;
      const byY = s0 + (sy * (c.y - cursor.y)) / fh;
      let next = sx && sy ? (Math.abs(byX - s0) >= Math.abs(byY - s0) ? byX : byY) : sx ? byX : byY;
      next = clampScale(next, display);
      if (Math.abs(next - scale) < 0.002) return;
      applyScale(next, anchor);
    }, 16),
  };
}

/** Fin du redimensionnement : le choix est retenu (relatif à l'automatique de cet écran). */
function resizeEnd() {
  if (!resizing) return;
  clearInterval(resizing.timer);
  resizing = null;
  const live = getWindow();
  if (!live) return;
  storeUserScale(scale / baseScale);
  announceScale();
  saveState();
}

/** Agrandir / restaurer, dans les deux modes. */
function toggleMaximize() {
  const live = getWindow();
  if (!live) return;

  if (mode !== 'ouvert') {
    if (live.isMaximized()) live.unmaximize();
    else live.maximize();
    return;
  }

  // Mode ouvert : la plus grande échelle qui tient à l'écran, décor et
  // Xenodys compris — le launcher grandit d'un bloc, rien ne s'étale.
  if (restoreBounds) {
    const back = restoreBounds;
    const s = restoreScale;
    restoreBounds = null;
    applyScale(s, { css: { x: 0, y: 0 }, screen: { x: back.x, y: back.y } });
    send(MAXIMIZE_CHANNEL, false);
    saveState();
    return;
  }
  const display = screen.getDisplayMatching(live.getBounds());
  restoreBounds = live.getBounds();
  restoreScale = scale;
  const s = Math.min(SCALE_MAX, fitScale(display));
  const t = totalOf();
  const a = workOf(display);
  applyScale(s, {
    css: { x: 0, y: 0 },
    screen: { x: a.x + (a.width - t.width * s) / 2, y: a.y + (a.height - t.height * s) / 2 },
  });
  send(MAXIMIZE_CHANNEL, true);
}

/** @returns {boolean} la fenêtre est-elle agrandie ? */
function isMaximized() {
  const live = getWindow();
  if (!live) return false;
  return mode === 'ouvert' ? restoreBounds !== null : live.isMaximized();
}

/**
 * Clics traversants (mode ouvert) : sur la marge vide, la souris doit atteindre
 * le bureau. `forward` garde les mouvements de souris pour le renderer, qui
 * peut ainsi rendre la main dès que le pointeur revient sur le cadre.
 * @param {boolean} passthrough
 */
function setPassthrough(passthrough) {
  const live = getWindow();
  if (!live || mode !== 'ouvert') return;
  live.setIgnoreMouseEvents(Boolean(passthrough), { forward: true });
}

/* ------------------------------------------------------------- déplacement */

/** Glisser en cours : décalage curseur → coin de la fenêtre, et minuterie. */
let drag = null;

/**
 * Début d'un glisser de la fenêtre (mode ouvert). Une fenêtre transparente ne
 * peut pas utiliser les zones de déplacement natives (`-webkit-app-region:
 * drag`) : elles ne transmettent pas les mouvements de souris à la page, qui
 * ne saurait plus alors quand rendre la main au bureau — les clics près des
 * boutons partaient sur l'application de dessous. On suit donc le curseur.
 */
function dragStart() {
  const live = getWindow();
  if (!live || drag) return;
  const cursor = screen.getCursorScreenPoint();
  const [x, y] = live.getPosition();
  drag = {
    dx: cursor.x - x,
    dy: cursor.y - y,
    timer: setInterval(() => {
      const w = getWindow();
      if (!w) return dragEnd();
      const c = screen.getCursorScreenPoint();
      w.setPosition(Math.round(c.x - drag.dx), Math.round(c.y - drag.dy));
    }, 8),
  };
}

/** Fin du glisser. */
function dragEnd() {
  if (!drag) return;
  clearInterval(drag.timer);
  drag = null;
  // Une fenêtre déplacée n'est plus « agrandie ».
  if (restoreBounds) {
    restoreBounds = null;
    send(MAXIMIZE_CHANNEL, false);
  }
  // Posée sur un autre écran : elle en prend l'échelle.
  followDisplay();
  saveState();
}

/**
 * Recrée la fenêtre — le mode ouvert ou compact se décide à la création
 * (une fenêtre ne devient pas transparente après coup).
 */
/**
 * Garde la fenêtre au-dessus de toutes les autres (la fin de la cinématique du
 * lancement : la fenêtre du jeu s'ouvre derrière elle), ou la rend au rang commun.
 * @param {boolean} on
 */
function setOnTop(on) {
  if (!win || win.isDestroyed()) return;
  try {
    if (on) win.setAlwaysOnTop(true, 'screen-saver');
    else win.setAlwaysOnTop(false);
  } catch {
    // Sans conséquence : au pire, le jeu passe devant l'animation.
  }
}

/** Bornes d'avant `coverScreen(true)`, rendues à `coverScreen(false)`. */
let coverBounds = null;

/**
 * La scène de chargement (mode ouvert) : la fenêtre transparente s'étend à tout
 * l'écran, au-dessus des fenêtres en plein écran comprises — la fenêtre du jeu
 * s'ouvre derrière elle, où qu'elle s'ouvre. `false` rend la place d'avant.
 * @param {boolean} on
 */
function coverScreen(on) {
  if (!win || win.isDestroyed() || mode !== 'ouvert') return;
  try {
    if (on) {
      if (coverBounds) return;
      coverBounds = win.getBounds();
      win.setBounds(screen.getDisplayMatching(coverBounds).bounds);
      // Sans `skipTransformProcessType`, macOS cacherait un instant la fenêtre
      // et l'icône du Dock à chaque appel.
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } else {
      if (!coverBounds) return;
      win.setVisibleOnAllWorkspaces(false, { skipTransformProcessType: true });
      win.setBounds(coverBounds);
      coverBounds = null;
    }
  } catch {
    // Sans conséquence : au pire, la fenêtre du jeu se devine sur les bords.
  }
}

/**
 * Les minuteries d'une fenêtre masquée sont ralenties par Chromium : la musique
 * (un séquenceur à minuterie) bégaierait pendant le chargement du jeu, quand
 * elle doit continuer. `false` pour ce moment-là.
 * @param {boolean} on
 */
function setThrottling(on) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.setBackgroundThrottling(Boolean(on));
  } catch {
    /* sans conséquence */
  }
}

function recreate() {
  const old = getWindow();
  const bounds = old ? old.getBounds() : null;
  // La nouvelle fenêtre naît AVANT que l'ancienne ne disparaisse : sinon
  // « toutes les fenêtres sont fermées » ferait quitter l'application.
  win = null;
  const next = create();
  if (old) {
    old.removeAllListeners('closed');
    old.destroy();
  }
  if (bounds && mode === 'compact') next.setPosition(bounds.x, bounds.y);
  logger.attach(next);
  return next;
}

/**
 * @returns {BrowserWindow|null} la fenêtre vivante, ou `null`
 */
function getWindow() {
  return win && !win.isDestroyed() ? win : null;
}

/**
 * Crée la fenêtre principale (ou remonte celle qui existe déjà).
 * @returns {BrowserWindow}
 */
function create() {
  const existing = getWindow();
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return existing;
  }

  // La préférence est lue ici, et non importée en tête : le magasin de
  // configuration charge le module de chemins, qui a besoin de l'app prête.
  const store = require('../main/services/store');
  let wantsOpen = true;
  try {
    wantsOpen = store.getConfig().launcher.window_open !== false;
  } catch (err) {
    logger.warn(`Préférence de fenêtre illisible (${err.message}) : mode ouvert par défaut.`);
  }
  // L'écran : celui où le launcher était, sinon celui de la souris.
  const saved = readState();
  const savedOpen = saved.ouvert && Number.isFinite(saved.ouvert.x) && Number.isFinite(saved.ouvert.y) ? saved.ouvert : null;
  const savedCompact = saved.compact && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(saved.compact[k])) ? saved.compact : null;
  const probe = wantsOpen && savedOpen
    ? { x: savedOpen.x, y: savedOpen.y, width: 400, height: 300 }
    : savedCompact;
  const display = pickDisplay(probe);
  displayId = display.id;

  const decided = decideLayout(wantsOpen, display);
  mode = decided.mode;
  layout = {
    frame: decided.frame,
    margin: decided.margin ?? { top: 0, right: 0, bottom: 0, left: 0 },
    tight: decided.tight === true,
  };
  margin = layout.margin;
  restoreBounds = null;
  if (mode === 'compact' && wantsOpen) logger.info(`Fenêtre compacte : ${decided.reason}.`);

  const open = mode === 'ouvert';
  const work = workOf(display);
  let bounds;
  let zoom;
  if (open) {
    baseScale = autoScale(display);
    scale = clampScale(baseScale * userScale(), display);
    const t = totalOf();
    const width = Math.round(t.width * scale);
    const height = Math.round(t.height * scale);
    // Le cadre reprend sa place (son coin haut-gauche), sinon le launcher est centré.
    const onScreen = savedOpen && visibleOn({ x: savedOpen.x, y: savedOpen.y, width: layout.frame.width * scale, height: layout.frame.height * scale }, display);
    const x = onScreen ? savedOpen.x - margin.left * scale : work.x + (work.width - width) / 2;
    const y = onScreen ? savedOpen.y - margin.top * scale : work.y + (work.height - height) / 2;
    bounds = { x: Math.round(x), y: Math.round(y), width, height };
    zoom = scale;
  } else {
    // Compacte : la fenêtre est le launcher ; sa taille d'office suit l'écran.
    baseScale = clamp(Math.floor(Math.min((work.width * 0.9) / WIDTH, (work.height * 0.9) / HEIGHT) * 20) / 20, 1, SCALE_MAX);
    const u = userScale();
    if (savedCompact && visibleOn(savedCompact, display)) {
      bounds = { ...savedCompact };
    } else {
      const width = Math.min(work.width, Math.round(WIDTH * baseScale * u));
      const height = Math.min(work.height, Math.round(HEIGHT * baseScale * u));
      bounds = { x: Math.round(work.x + (work.width - width) / 2), y: Math.round(work.y + (work.height - height) / 2), width, height };
    }
    zoom = compactZoom(bounds.width, bounds.height);
    scale = zoom;
  }

  const geometry = open
    ? {
        ...bounds,
        resizable: false,
        maximizable: false,
        fullscreenable: false,
        transparent: true,
        hasShadow: false,
        // Fond entièrement transparent : c'est le cadre CSS qui dessine le launcher.
        backgroundColor: '#00000000',
        // Pas de boutons natifs macOS flottant dans la marge transparente.
        titleBarStyle: 'default',
      }
    : {
        ...bounds,
        // La maquette rétrécit avec la fenêtre (zoom), jusqu'à 70 %.
        minWidth: Math.round(WIDTH * SCALE_MIN),
        minHeight: Math.round(HEIGHT * SCALE_MIN),
        resizable: true,
        titleBarStyle: process.platform === 'darwin' ? 'hidden' : 'default',
        backgroundColor: BACKGROUND,
      };

  win = new BrowserWindow({
    title: app.getName(),
    ...geometry,
    frame: false,
    show: false,
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: false,
      webSecurity: true,
      spellcheck: false,
      // L'échelle du launcher (voir plus haut) : dès la première image.
      zoomFactor: zoom,
      // La vidéo de fond et les jauges doivent continuer à tourner fenêtre réduite.
      backgroundThrottling: false,
    },
  });

  win.setMenuBarVisibility(false);

  // Affichage seulement quand la première image est prête : pas de flash blanc.
  win.once('ready-to-show', () => {
    const live = getWindow();
    if (!live) return;
    live.show();
    if (DEV_TOOLS) live.webContents.openDevTools({ mode: 'detach' });
  });

  // Le renderer redessine son bouton « restaurer » d'après cet événement.
  win.on('maximize', () => send(MAXIMIZE_CHANNEL, true));
  win.on('unmaximize', () => send(MAXIMIZE_CHANNEL, false));

  // Pas de zoom au pavé tactile ni au clavier : l'échelle, c'est le launcher qui la tient.
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  win.webContents.on('before-input-event', (event, input) => {
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    if (mod && input.type === 'keyDown' && ['+', '=', '-', '_', '0'].includes(input.key)) event.preventDefault();
  });
  // Chromium retient le zoom par origine : on le remet à chaque chargement.
  win.webContents.on('did-finish-load', () => {
    const live = getWindow();
    if (!live) return;
    live.webContents.setZoomFactor(scale);
    announceScale();
  });
  // Compacte : la maquette suit la taille de la fenêtre.
  win.on('resize', () => {
    const live = getWindow();
    if (!live || mode !== 'compact') return;
    const [w, h] = live.getContentSize();
    const z = compactZoom(w, h);
    if (Math.abs(z - scale) > 0.001) {
      scale = z;
      live.webContents.setZoomFactor(z);
      announceScale();
    }
    saveState();
  });
  win.on('moved', () => {
    if (mode === 'compact') saveState();
  });

  // Écran débranché, résolution ou mise à l'échelle changée : le launcher suit.
  if (!screenWatched) {
    screenWatched = true;
    const later = () => setTimeout(followDisplay, 300);
    screen.on('display-metrics-changed', later);
    screen.on('display-removed', later);
    screen.on('display-added', later);
  }

  win.on('close', () => saveState(true));
  win.on('closed', () => {
    dragEnd();
    resizeEnd();
    win = null;
  });
  win.on('blur', () => {
    dragEnd();
    resizeEnd();
  });

  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    logger.error(`Chargement de l'interface impossible (${code} ${description}) : ${url}`);
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error(`Le rendu s'est interrompu : ${details.reason} (${details.exitCode}).`);
  });

  win.webContents.on('unresponsive', () => logger.warn("L'interface ne répond plus."));
  win.webContents.on('responsive', () => logger.info("L'interface répond de nouveau."));

  // Le mode et la marge voyagent dans l'adresse de la page : le renderer les
  // lit avant même le premier rendu (assets/js/frame.js), sans aller-retour IPC.
  const query = { fenetre: mode };
  if (open) {
    query.mt = String(margin.top);
    query.mr = String(margin.right);
    query.mb = String(margin.bottom);
    query.ml = String(margin.left);
    query.fw = String(layout.frame.width);
    query.fh = String(layout.frame.height);
  }
  win.loadFile(path.join(__dirname, '..', 'launcher.html'), { query }).catch((err) => {
    logger.error("Impossible de charger launcher.html :", err);
  });

  return win;
}

/**
 * Envoie un message au renderer si la fenêtre est encore vivante.
 * @param {string} channel
 * @param {...unknown} args
 */
function send(channel, ...args) {
  const live = getWindow();
  if (!live) return;
  const wc = live.webContents;
  if (!wc || wc.isDestroyed()) return;
  wc.send(channel, ...args);
}

/** Ferme et libère la fenêtre. */
function destroy() {
  const live = getWindow();
  if (live) live.destroy();
  win = null;
}

module.exports = {
  create,
  recreate,
  getWindow,
  destroy,
  windowMode,
  toggleMaximize,
  isMaximized,
  resizeStart,
  resizeEnd,
  setUserScale,
  resetPlacement,
  currentScale: () => ({ scale, base: baseScale, user: userScale(), mode }),
  setPassthrough,
  dragStart,
  dragEnd,
  setOnTop,
  coverScreen,
  setThrottling,
};
