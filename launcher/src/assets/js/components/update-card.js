/**
 * La mise à jour du launcher, à l'écran.
 *
 * Un encart reste affiché tant qu'une nouvelle version se télécharge : version,
 * avancement (pour cent, mégaoctets), barre. Une fois la version prête, il le dit
 * et propose « Redémarrer maintenant » — le launcher s'installe et se rouvre seul
 * (`opm.updater.install()`) — ou « Plus tard » : elle s'installera à la
 * prochaine fermeture, comme avant.
 *
 * Jamais pendant une partie ni une préparation : le bouton attend la fin du jeu,
 * il ne coupe rien.
 *
 * L'état vient du magasin (`store.updater`, rempli par renderer.js à partir des
 * événements `UpdaterEvent`).
 */

import { store } from '../utils/state.js';

/** États du jeu pendant lesquels on ne redémarre pas le launcher. */
const BUSY = new Set(['check', 'download', 'extract', 'patch', 'launching', 'running']);

const mo = (bytes) => (bytes / 1048576).toFixed(bytes >= 104857600 ? 0 : 1).replace('.', ',');

/**
 * @param {HTMLElement} host  le cadre du launcher
 * @param {{install: () => Promise<boolean>|boolean}} actions
 */
export function createUpdateCard(host, { install }) {
  const card = document.createElement('section');
  card.className = 'opm-update';
  card.hidden = true;
  card.setAttribute('role', 'status');
  card.setAttribute('aria-live', 'polite');
  card.innerHTML = `
    <div class="opm-update__head">
      <span class="opm-update__dot" aria-hidden="true"></span>
      <p class="opm-update__kicker">MISE À JOUR DU LAUNCHER</p>
      <button type="button" class="opm-update__close" data-action="update-hide" aria-label="Masquer">×</button>
    </div>
    <p class="opm-update__title" data-bind="update-title"></p>
    <p class="opm-update__line" data-bind="update-line"></p>
    <div class="opm-update__bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
      <div class="opm-update__fill" data-el="update-fill"></div>
    </div>
    <div class="opm-update__actions">
      <button type="button" class="opm-btn opm-btn--aqua opm-update__go" data-action="update-install">REDÉMARRER MAINTENANT</button>
      <button type="button" class="opm-btn opm-btn--ghost opm-update__later" data-action="update-later">PLUS TARD</button>
    </div>`;
  host.appendChild(card);

  const $ = (sel) => card.querySelector(sel);
  const title = $('[data-bind="update-title"]');
  const line = $('[data-bind="update-line"]');
  const bar = $('.opm-update__bar');
  const fill = $('[data-el="update-fill"]');
  const go = $('[data-action="update-install"]');
  const later = $('[data-action="update-later"]');

  /** Masqué par le joueur : jusqu'au prochain changement d'étape. */
  let hiddenFor = null;
  let installing = false;

  function render(state) {
    const u = state.updater ?? {};
    const phase = u.state === 'available' ? 'downloading' : u.state;
    const shown = (phase === 'downloading' || phase === 'downloaded') && hiddenFor !== phase;
    card.hidden = !shown;
    if (!shown) return;
    card.dataset.phase = phase;
    const version = u.version ? ` ${u.version}` : '';
    const pct = Math.max(0, Math.min(100, Math.round(u.percent ?? 0)));
    if (phase === 'downloading') {
      title.textContent = `Version${version} en cours de téléchargement`;
      line.textContent = u.total > 0 ? `${pct} % · ${mo(u.transferred ?? 0)} / ${mo(u.total)} Mo` : `${pct} %`;
      bar.hidden = false;
      fill.style.width = `${pct}%`;
      bar.setAttribute('aria-valuenow', String(pct));
      go.hidden = true;
      later.hidden = true;
      return;
    }
    // Prête.
    const busy = BUSY.has(state.game?.state);
    title.textContent = `La version${version} est prête`;
    line.textContent = installing
      ? 'Redémarrage du launcher…'
      : busy
        ? 'Elle s\'installera après la partie : redémarre le launcher quand tu auras fini.'
        : 'Redémarre le launcher pour l\'installer.';
    bar.hidden = true;
    go.hidden = false;
    later.hidden = false;
    go.disabled = busy || installing;
    later.disabled = installing;
    go.title = busy ? 'Disponible après la partie' : '';
  }

  card.addEventListener('click', async (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'update-hide' || action === 'update-later') {
      hiddenFor = store.get().updater?.state === 'downloaded' ? 'downloaded' : 'downloading';
      render(store.get());
    }
    if (action === 'update-install' && !installing) {
      installing = true;
      render(store.get());
      let ok = false;
      try {
        ok = await install();
      } catch {
        ok = false;
      }
      if (!ok) {
        installing = false;
        line.textContent = 'Le redémarrage n\'a pas pu se faire : la mise à jour s\'installera à la fermeture du launcher.';
        go.disabled = false;
      }
    }
  });

  let lastPhase = null;
  store.subscribe((state, changed) => {
    if (!changed.has('updater') && !changed.has('game')) return;
    // Une nouvelle étape ré-affiche l'encart, même s'il avait été masqué.
    const phase = state.updater?.state;
    if (phase !== lastPhase) {
      if (hiddenFor && phase !== hiddenFor && !(hiddenFor === 'downloading' && phase === 'available')) hiddenFor = null;
      lastPhase = phase;
    }
    render(state);
  });
  render(store.get());

  return {
    dispose() {
      card.remove();
    },
  };
}
