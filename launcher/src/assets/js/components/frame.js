/**
 * Fenêtre ouverte — comportement du cadre.
 *
 * En mode ouvert (assets/js/frame.js, layout/frame.css), la fenêtre est plus
 * grande que le launcher, et transparente autour. Deux choses à gérer ici :
 *
 *   1. **Clics traversants.** Sur la marge vide, la souris doit atteindre le
 *      bureau, comme si la fenêtre n'existait pas. Le processus principal laisse
 *      passer les clics (`setIgnoreMouseEvents(true, {forward: true})`) tout en
 *      continuant à nous envoyer les mouvements de la souris : dès qu'elle
 *      revient sur le cadre, on reprend la main.
 *
 *   2. **Redimensionnement.** Une fenêtre transparente ne se redimensionne pas
 *      par ses bords natifs : les bords et les coins du cadre, et sa poignée,
 *      changent l'échelle du launcher (il garde ses proportions).
 *
 *   3. **Déplacement.** Les zones de déplacement natives ne transmettent pas
 *      les mouvements de souris : on les retire, et le glisser de la barre de
 *      titre est suivi par le processus principal.
 *
 * En mode compact, rien de tout cela : la fenêtre est le cadre.
 */

/** Ce qui capte la souris : le cadre et tout ce qui est marqué `data-hit`. */
const HIT = '[data-el="frame"], [data-hit]';

/**
 * @returns {boolean} la fenêtre est-elle en mode ouvert ?
 */
export function isOpen() {
  return document.documentElement.dataset.fenetre === 'ouvert';
}

/**
 * Branche le cadre. Sans effet en mode compact.
 * @param {{setPassthrough: Function, resize: Function, drag: Function, maximize: Function}} win  `opm.window`
 */
export function wireFrame(win) {
  if (!isOpen()) return;

  const frame = document.querySelector('[data-el="frame"]');
  const grip = document.querySelector('[data-el="grip"]');
  if (!frame) return;

  /* --------------------------------------------------- clics traversants */

  let passing = null; // inconnu au départ : le premier mouvement tranche
  let dragging = false;

  const setPassing = (value) => {
    if (passing === value) return;
    passing = value;
    win.setPassthrough(value);
  };

  const track = (event) => {
    if (dragging) return;
    const target = document.elementFromPoint(event.clientX, event.clientY);
    setPassing(!(target && target.closest(HIT)));
  };

  window.addEventListener('mousemove', track, { passive: true });
  // La souris quitte la fenêtre : on rend la main au bureau.
  document.documentElement.addEventListener('mouseleave', () => {
    if (!dragging) setPassing(true);
  });
  // Au démarrage, la souris n'a pas encore bougé : la marge laisse passer.
  setPassing(true);

  /* ------------------------------------------------- déplacement */

  // Les barres de titre déplacent la fenêtre (layout/frame.css leur retire la
  // zone de déplacement native, qui empêchait de rendre la main au bureau).
  const NOT_DRAG = 'button, a, input, select, textarea, [role="tab"], [data-action]';
  let moving = null;
  const stopMove = () => {
    if (!moving) return;
    moving = null;
    dragging = false;
    win.drag('end');
  };
  document.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const bar = event.target.closest?.('.opm-titlebar');
    if (!bar || event.target.closest(NOT_DRAG)) return;
    moving = event.pointerId;
    dragging = true;
    setPassing(false);
    bar.setPointerCapture?.(event.pointerId);
    win.drag('start');
  });
  document.addEventListener('pointerup', stopMove);
  document.addEventListener('pointercancel', stopMove);
  window.addEventListener('blur', stopMove);
  // Double-clic sur la barre : agrandir / restaurer, comme une fenêtre native.
  document.addEventListener('dblclick', (event) => {
    const bar = event.target.closest?.('.opm-titlebar');
    if (bar && !event.target.closest(NOT_DRAG)) win.maximize();
  });

  /* ------------------------------------------------- redimensionnement */

  // Les bords et les coins du cadre, et la poignée (coin bas-droit) : on les
  // saisit pour agrandir ou réduire le launcher. Il garde ses proportions — tout
  // grandit d'un bloc — et c'est le processus principal qui suit le curseur
  // (mainWindow.resizeStart), comme pour le déplacement.
  for (const edge of ['n', 's', 'e', 'w', 'ne', 'nw', 'sw']) {
    const zone = document.createElement('div');
    zone.className = 'opm-edge';
    zone.dataset.edge = edge;
    zone.dataset.hit = '';
    zone.setAttribute('aria-hidden', 'true');
    frame.appendChild(zone);
  }
  if (grip) grip.dataset.edge = 'se';

  let resizing = null;
  const stopResize = (event) => {
    if (!resizing) return;
    const { target, pointerId } = resizing;
    resizing = null;
    dragging = false;
    delete target.dataset.dragging;
    if (event && target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
    win.resize('end');
  };
  document.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const target = event.target.closest?.('.opm-edge, [data-el="grip"]');
    if (!target || !target.dataset.edge) return;
    event.preventDefault();
    event.stopPropagation();
    dragging = true;
    setPassing(false);
    target.setPointerCapture?.(event.pointerId);
    target.dataset.dragging = '';
    resizing = { target, pointerId: event.pointerId };
    win.resize('start', target.dataset.edge);
  }, true);
  document.addEventListener('pointerup', stopResize);
  document.addEventListener('pointercancel', stopResize);
  window.addEventListener('blur', () => stopResize(null));
}
