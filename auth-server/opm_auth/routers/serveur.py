"""Routeur du serveur de jeu — ``/api/v1/serveur`` (contrat Gigots v1, ``docs/API.md`` §1.6).

Appelé par le serveur Minecraft (mod OPMCustom), jamais par un joueur :

``GET  /serveur/gigots/{uuid}``           solde du joueur
``POST /serveur/gigots/{uuid}/debit``     retirer des Gigots (achat en jeu)
``POST /serveur/gigots/{uuid}/credit``    en rendre ou en donner
``GET  /serveur/gigots/{uuid}/journal``   les opérations du jeu, récentes d'abord

Authentification : ``X-OPM-Cle-Serveur`` (``OPM_GAME_SERVER_KEYS``, comparée en
temps constant) ; ``X-OPM-Serveur`` nomme le serveur appelant, gardé dans le
journal. Les erreurs suivent le format du contrat,
``{"erreur": "<code>", "message": "<français>"}`` — et non le format
``{"error", …}`` du launcher : c'est l'interface convenue avec OPMCustom.
"""

from __future__ import annotations

import hmac
import logging
from collections.abc import Awaitable, Callable
from typing import Annotated, Any

from fastapi import APIRouter, Header, Request
from fastapi.responses import JSONResponse

from opm_auth.config import _split_csv, get_settings
from opm_auth.db import SessionDep
from opm_auth.security.deps import ApiError
from opm_auth.security.ratelimit import client_ip, enforce
from opm_auth.services import gigots
from opm_auth.services.gigots import GigotsError

__all__ = ["router"]

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/serveur", tags=["serveur"])

#: Longueur minimale d'une clé de serveur.
KEY_MIN_LENGTH = 32


def _keys() -> list[str]:
    return [k for k in _split_csv(get_settings().game_server_keys) if len(k) >= KEY_MIN_LENGTH]


def _error(exc: GigotsError) -> JSONResponse:
    return JSONResponse(
        {"erreur": exc.code, "message": exc.message, **exc.extra},
        status_code=exc.status,
        headers=exc.headers,
    )


async def _guard(request: Request, key: str | None, serveur: str | None) -> str:
    """Vérifie la clé du serveur de jeu ; rend le nom du serveur appelant."""
    keys = _keys()
    if not keys:
        raise GigotsError(
            503, "indisponible", "Les Gigots en jeu ne sont pas activés sur ce serveur."
        )
    ip = client_ip(request)
    given = (key or "").encode()
    # Toutes les clés sont comparées : la durée ne dit pas laquelle a failli.
    ok = False
    for candidate in keys:
        ok |= hmac.compare_digest(given, candidate.encode())
    if not ok:
        await _limit("serveur.cle.ip", ip)
        logger.warning("Gigots : clé de serveur refusée.")
        raise GigotsError(401, "cle_invalide", "Clé de serveur invalide.")
    await _limit("serveur.gigots.ip", ip)
    name = (serveur or "").strip()
    if not gigots.SERVEUR_RE.match(name):
        raise gigots.invalid(
            "« X-OPM-Serveur » : 32 caractères au plus parmi A-Z, a-z, 0-9, « . », « _ », « - »."
        )
    return name


async def _limit(rule: str, ip: str) -> None:
    try:
        await enforce(rule, ip)
    except ApiError as exc:
        if exc.status_code != 429:
            raise
        retry = str((exc.details or {}).get("retry_after", 60))
        raise GigotsError(
            429,
            "trop_de_requetes",
            "Trop de requêtes, réessayez plus tard.",
            headers={"Retry-After": retry},
        ) from exc


async def _run(call: Callable[[], Awaitable[dict[str, Any]]]) -> JSONResponse:
    try:
        return JSONResponse(await call())
    except GigotsError as exc:
        return _error(exc)


KeyHeader = Annotated[str | None, Header(alias="X-OPM-Cle-Serveur")]
ServeurHeader = Annotated[str | None, Header(alias="X-OPM-Serveur")]


@router.get("/gigots/{uuid}", summary="Solde de Gigots d'un joueur (serveur de jeu)")
async def solde(
    uuid: str,
    request: Request,
    session: SessionDep,
    cle: KeyHeader = None,
    serveur: ServeurHeader = None,
) -> JSONResponse:
    async def call() -> dict[str, Any]:
        await _guard(request, cle, serveur)
        return await gigots.balance(session, uuid)

    return await _run(call)


async def _body(request: Request) -> Any:
    try:
        return await request.json()
    except ValueError as exc:
        raise gigots.invalid("Corps JSON illisible.") from exc


@router.post("/gigots/{uuid}/debit", summary="Retirer des Gigots (achat en jeu)")
async def debit(
    uuid: str,
    request: Request,
    session: SessionDep,
    cle: KeyHeader = None,
    serveur: ServeurHeader = None,
) -> JSONResponse:
    async def call() -> dict[str, Any]:
        name = await _guard(request, cle, serveur)
        return await gigots.apply(session, uuid, "debit", await _body(request), name)

    return await _run(call)


@router.post("/gigots/{uuid}/credit", summary="Rendre ou donner des Gigots")
async def credit(
    uuid: str,
    request: Request,
    session: SessionDep,
    cle: KeyHeader = None,
    serveur: ServeurHeader = None,
) -> JSONResponse:
    async def call() -> dict[str, Any]:
        name = await _guard(request, cle, serveur)
        return await gigots.apply(session, uuid, "credit", await _body(request), name)

    return await _run(call)


@router.get("/gigots/{uuid}/journal", summary="Opérations de Gigots du jeu, récentes d'abord")
async def journal(
    uuid: str,
    request: Request,
    session: SessionDep,
    limite: str | None = None,
    avant: str | None = None,
    cle: KeyHeader = None,
    serveur: ServeurHeader = None,
) -> JSONResponse:
    async def call() -> dict[str, Any]:
        await _guard(request, cle, serveur)
        try:
            n = 50 if limite is None else int(limite)
            before = None if avant is None else int(avant)
        except ValueError as exc:
            raise gigots.invalid("« limite » et « avant » sont des entiers.") from exc
        if not 1 <= n <= 200:
            raise gigots.invalid("« limite » : de 1 à 200.")
        return await gigots.journal(session, uuid, n, before)

    return await _run(call)
