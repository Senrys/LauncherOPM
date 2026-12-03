/**
 * Le modpack de l'instance comparé à son manifeste (`files.json`), fichier par
 * fichier : présence, taille, SHA-1.
 *
 *   state(instanceDir, url, ignored)   ce qui manque, ce qui diffère, ce qui est en trop
 *   repair(instanceDir, entries, onProgress)
 *                                     retélécharge et CONTRÔLE chaque fichier
 *
 * Pourquoi ce module, alors que `minecraft-java-core` vérifie déjà : la
 * bibliothèque tolère un téléchargement raté (délai, coupure, réponse 404 ou 502
 * pendant que le modpack est déposé sur le serveur) — elle le signale, puis
 * démarre le jeu quand même, avec l'ancien mod ou sans lui, parfois avec la page
 * d'erreur du serveur enregistrée à la place du `.jar`. Ici, un fichier n'est
 * posé qu'après avoir prouvé qu'il a la bonne empreinte, et le jeu ne démarre
 * pas tant qu'un seul diffère (services/game.js).
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');

const logger = require('./logger');

/** Lecture du manifeste. */
const MANIFEST_TIMEOUT_MS = 15_000;
/** Sans un octet reçu pendant ce temps, le téléchargement est abandonné (puis réessayé). */
const IDLE_TIMEOUT_MS = 30_000;
/** Essais par fichier. */
const ATTEMPTS = 3;
/** Téléchargements simultanés. */
const PARALLEL = 2;

/**
 * Empreintes déjà calculées : `chemin → {size, mtimeMs, ino, sha1}`. Un fichier
 * dont la taille, la date et l'inode n'ont pas bougé n'est pas relu — le contrôle
 * reste rapide même répété à chaque retour sur le launcher.
 * @type {Map<string, {size: number, mtimeMs: number, ino: number, sha1: string}>}
 */
const hashes = new Map();

function normalize(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

async function sha1Of(file, stat) {
  const known = hashes.get(file);
  if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs && known.ino === stat.ino) {
    return known.sha1;
  }
  const hash = crypto.createHash('sha1');
  await pipeline(fs.createReadStream(file), new Transform({
    transform(chunk, _enc, done) {
      hash.update(chunk);
      done();
    },
  }));
  const sha1 = hash.digest('hex');
  hashes.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, sha1 });
  return sha1;
}

/**
 * Le manifeste du modpack : `[{path, hash, size, url}]`.
 * @param {string} url
 * @returns {Promise<{path: string, hash: string, size: number, url: string}[]>}
 */
async function manifest(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MANIFEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`manifeste du modpack : HTTP ${res.status}`);
    const list = await res.json();
    if (!Array.isArray(list)) throw new Error('manifeste du modpack illisible');
    return list
      .filter((e) => e && typeof e.path === 'string' && e.path && typeof e.url === 'string')
      .map((e) => ({
        path: normalize(e.path),
        hash: String(e.hash || '').toLowerCase(),
        size: Number.isFinite(e.size) ? e.size : null,
        url: e.url,
      }));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ce qui, dans l'instance, ne correspond pas au manifeste.
 *
 * - `outdated` : fichiers du manifeste absents, ou de taille ou d'empreinte
 *   différente — à (re)télécharger ;
 * - `extra` : `.jar` de `mods/` absents du manifeste (hors fichiers du launcher)
 *   — la vérification complète les retire.
 *
 * Un chemin de `ignored` qui existe déjà n'est pas contrôlé, comme le fait la
 * bibliothèque (réglages du joueur : `options.txt`, `servers.dat`…).
 *
 * @param {string} instanceDir
 * @param {string} url        `files.json` de l'instance
 * @param {string[]} ignored  chemins relatifs à l'instance
 * @returns {Promise<{ok: boolean, outdated: object[], extra: string[], total: number}>}
 */
async function state(instanceDir, url, ignored = []) {
  const entries = await manifest(url);
  const skip = new Set(ignored.map(normalize));
  const outdated = [];

  for (const entry of entries) {
    const file = path.join(instanceDir, entry.path);
    let stat = null;
    try {
      stat = await fsp.stat(file);
    } catch {
      /* absent */
    }
    if (!stat || !stat.isFile()) {
      outdated.push(entry);
      continue;
    }
    if (skip.has(entry.path)) continue;
    if (entry.size !== null && stat.size !== entry.size) {
      outdated.push(entry);
      continue;
    }
    if (entry.hash) {
      try {
        if ((await sha1Of(file, stat)) !== entry.hash) outdated.push(entry);
      } catch {
        outdated.push(entry);
      }
    }
  }

  const listed = new Set(entries.map((e) => e.path));
  const extra = [];
  try {
    for (const name of await fsp.readdir(path.join(instanceDir, 'mods'))) {
      const rel = `mods/${name}`;
      if (!name.toLowerCase().endsWith('.jar') || listed.has(rel) || skip.has(rel)) continue;
      extra.push(rel);
    }
  } catch {
    /* pas encore de dossier mods/ */
  }

  return { ok: outdated.length === 0 && extra.length === 0, outdated, extra, total: entries.length };
}

/**
 * Télécharge un fichier dans `<cible>.opm-part`, contrôle taille et SHA-1, puis le
 * met à sa place d'un seul coup. Une réponse HTTP en erreur n'est jamais écrite.
 */
async function fetchVerified(entry, target, onBytes) {
  const part = `${target}.opm-part`;
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const controller = new AbortController();
  let idle = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
  };
  try {
    const res = await fetch(entry.url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const hash = crypto.createHash('sha1');
    let size = 0;
    await pipeline(
      Readable.fromWeb(res.body),
      new Transform({
        transform(chunk, _enc, done) {
          touch();
          hash.update(chunk);
          size += chunk.length;
          onBytes(chunk.length);
          done(null, chunk);
        },
      }),
      fs.createWriteStream(part)
    );
    const sha1 = hash.digest('hex');
    if (entry.size !== null && size !== entry.size) throw new Error(`taille ${size} au lieu de ${entry.size}`);
    if (entry.hash && sha1 !== entry.hash) throw new Error('empreinte différente du manifeste');
    await fsp.rename(part, target);
  } catch (err) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw err;
  } finally {
    clearTimeout(idle);
  }
}

/**
 * Retélécharge les fichiers donnés, avec contrôle, jusqu'à `ATTEMPTS` essais chacun.
 * @param {string} instanceDir
 * @param {{path: string, hash: string, size: number|null, url: string}[]} entries
 * @param {(done: number, total: number) => void} [onProgress]  octets
 * @returns {Promise<{path: string, error: string}[]>} les fichiers restés en échec
 */
async function repair(instanceDir, entries, onProgress = () => {}) {
  const total = entries.reduce((n, e) => n + (e.size || 0), 0);
  let done = 0;
  const failed = [];
  const queue = [...entries];

  const worker = async () => {
    while (queue.length) {
      const entry = queue.shift();
      const target = path.join(instanceDir, entry.path);
      let last = null;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        let got = 0;
        try {
          await fetchVerified(entry, target, (n) => {
            got += n;
            done += n;
            onProgress(done, total);
          });
          hashes.delete(target);
          last = null;
          break;
        } catch (err) {
          done -= got;
          last = err;
          logger.warn(`Modpack : ${entry.path}, essai ${attempt}/${ATTEMPTS} raté (${err.message}).`);
          if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
      }
      if (last) failed.push({ path: entry.path, error: last.message });
    }
  };

  await Promise.all(Array.from({ length: Math.min(PARALLEL, entries.length) }, worker));
  return failed;
}

module.exports = { manifest, state, repair };
