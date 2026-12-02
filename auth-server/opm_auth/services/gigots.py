"""Les Gigots en jeu — contrat Gigots v1 (``docs/API.md`` §1.6).

``users.gigot`` est le **seul** solde (``NULL`` = 0). Le site le crédite (achats
Stripe, ``boutique.py``) ; le serveur de jeu (mod OPMCustom) le lit, le débite
et le crédite par ``/api/v1/serveur/gigots`` ; le launcher et le mod OPM ne font
que l'afficher.

Deux garanties :

* **Le solde ne passe jamais sous zéro et aucune écriture ne se perd.** Le
  retrait est une seule instruction conditionnelle
  (``UPDATE … SET gigot = coalesce(gigot, 0) - n WHERE coalesce(gigot, 0) >= n
  RETURNING gigot``) : atomique dans la base, quel que soit l'écrivain d'en face
  (le site crédite de son côté).
* **Une opération n'est appliquée qu'une fois.** Le serveur de jeu tire une clé
  par opération et la renvoie telle quelle à chaque nouvel essai ; la contrainte
  ``UNIQUE`` du journal tranche, même entre deux requêtes simultanées. Le solde
  et la ligne du journal sont validés dans la même transaction.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from opm_auth.models import Ban, GigotOperation, McLink, User, utcnow

__all__ = [
    "MONTANT_MAX",
    "GigotsError",
    "apply",
    "balance",
    "journal",
    "normalize_uuid",
    "purchase_url",
]

#: Montant maximal d'une opération.
MONTANT_MAX = 1_000_000
#: Plafond du solde : ``users.gigot`` est un INTEGER.
SOLDE_MAX = 2_147_483_647

_UUID_PLAIN = re.compile(r"^[0-9a-f]{32}$")
_UUID_DASHED = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
OPERATION_RE = re.compile(r"^[A-Za-z0-9:_-]{1,64}$")
SERVEUR_RE = re.compile(r"^[A-Za-z0-9._-]{0,32}$")


class GigotsError(Exception):
    """Erreur du contrat : code HTTP, code métier, message français, champs en plus."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        extra: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra or {}
        self.headers = headers


def purchase_url(settings: Any) -> str:
    """La page d'achat des Gigots : ``OPM_GIGOTS_PURCHASE_URL``, sinon l'accueil du site
    avec ``?boutique=1``, qui ouvre son panneau Boutique (connexion d'abord au besoin)."""
    return settings.gigots_purchase_url.strip() or settings.site_url.rstrip("/") + "/?boutique=1"


def invalid(message: str) -> GigotsError:
    return GigotsError(400, "requete_invalide", message)


def normalize_uuid(raw: str) -> str:
    """UUID Minecraft en 32 hexadécimaux minuscules (tirets acceptés)."""
    value = (raw or "").strip().lower()
    if _UUID_DASHED.match(value):
        value = value.replace("-", "")
    if not _UUID_PLAIN.match(value):
        raise invalid("UUID Minecraft illisible.")
    return value


@dataclass(frozen=True, slots=True)
class Joueur:
    user_id: int
    uuid: str
    pseudo: str


async def _joueur(session: AsyncSession, uuid: str) -> Joueur:
    link = await session.scalar(select(McLink).where(McLink.minecraft_uuid == uuid))
    if link is None:
        raise GigotsError(404, "joueur_non_lie", "Aucun compte du site n'est lié à ce joueur.")
    return Joueur(link.user_id, link.minecraft_uuid, link.minecraft_username)


async def _solde(session: AsyncSession, user_id: int) -> int:
    value = await session.scalar(select(func.coalesce(User.gigot, 0)).where(User.id == user_id))
    return int(value or 0)


async def _bloque(session: AsyncSession, user_id: int) -> bool:
    now = utcnow()
    bans = (await session.scalars(select(Ban).where(Ban.user_id == user_id))).all()
    return any(ban.is_active(now) for ban in bans)


async def balance(session: AsyncSession, raw_uuid: str) -> dict[str, Any]:
    """``GET /serveur/gigots/{uuid}``."""
    joueur = await _joueur(session, normalize_uuid(raw_uuid))
    return {
        "uuid": joueur.uuid,
        "pseudo": joueur.pseudo,
        "solde": await _solde(session, joueur.user_id),
    }


def _check_body(body: Any) -> tuple[str, int, str, str]:
    if not isinstance(body, dict):
        raise invalid("Corps JSON attendu.")
    operation = body.get("operation")
    montant = body.get("montant")
    raison = body.get("raison")
    detail = body.get("detail", "")
    if not isinstance(operation, str) or not OPERATION_RE.match(operation):
        raise invalid("« operation » : 1 à 64 caractères parmi A-Z, a-z, 0-9, « : », « _ », « - ».")
    if isinstance(montant, bool) or not isinstance(montant, int) or not 0 < montant <= MONTANT_MAX:
        raise invalid(f"« montant » : entier de 1 à {MONTANT_MAX}.")
    if not isinstance(raison, str) or not 1 <= len(raison) <= 64:
        raise invalid("« raison » : 1 à 64 caractères.")
    if detail is None:
        detail = ""
    if not isinstance(detail, str) or len(detail) > 200:
        raise invalid("« detail » : 200 caractères au plus.")
    return operation, montant, raison, detail


async def _replay(
    session: AsyncSession, existing: GigotOperation, joueur: Joueur, sens: str, montant: int
) -> dict[str, Any]:
    """La même clé revient : même opération → déjà faite ; une autre → conflit."""
    if existing.user_id != joueur.user_id or existing.sens != sens or existing.montant != montant:
        raise GigotsError(
            409, "operation_conflit", "Cette clé d'opération a déjà servi pour une autre opération."
        )
    return {
        "operation": existing.operation,
        "solde": await _solde(session, joueur.user_id),
        "deja_faite": True,
    }


async def apply(
    session: AsyncSession, raw_uuid: str, sens: str, body: Any, serveur: str
) -> dict[str, Any]:
    """``POST /serveur/gigots/{uuid}/debit`` et ``…/credit``."""
    uuid = normalize_uuid(raw_uuid)
    operation, montant, raison, detail = _check_body(body)
    joueur = await _joueur(session, uuid)

    existing = await session.scalar(
        select(GigotOperation).where(GigotOperation.operation == operation)
    )
    if existing is not None:
        return await _replay(session, existing, joueur, sens, montant)
    if await _bloque(session, joueur.user_id):
        raise GigotsError(423, "compte_bloque", "Ce compte est suspendu.")

    current = func.coalesce(User.gigot, 0)
    stmt = update(User).where(User.id == joueur.user_id)
    if sens == "debit":
        stmt = stmt.where(current >= montant).values(gigot=current - montant)
    else:
        stmt = stmt.where(current <= SOLDE_MAX - montant).values(gigot=current + montant)
    stmt = stmt.returning(User.gigot).execution_options(synchronize_session=False)
    solde = (await session.execute(stmt)).scalar_one_or_none()
    if solde is None:
        actuel = await _solde(session, joueur.user_id)
        await session.rollback()
        if sens == "debit":
            raise GigotsError(
                409, "solde_insuffisant", "Pas assez de Gigots.", extra={"solde": actuel}
            )
        raise invalid("Le solde maximal serait dépassé.")

    session.add(
        GigotOperation(
            operation=operation,
            user_id=joueur.user_id,
            minecraft_uuid=uuid,
            sens=sens,
            montant=montant,
            solde_apres=int(solde),
            raison=raison,
            detail=detail,
            serveur=serveur,
        )
    )
    try:
        await session.commit()
    except IntegrityError:
        # La même clé, validée entre-temps par une requête simultanée : le
        # retrait d'ici est annulé avec la transaction.
        await session.rollback()
        existing = await session.scalar(
            select(GigotOperation).where(GigotOperation.operation == operation)
        )
        if existing is None:
            raise
        return await _replay(session, existing, joueur, sens, montant)
    return {"operation": operation, "solde": int(solde), "deja_faite": False}


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    value = value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    return value.isoformat().replace("+00:00", "Z")


async def journal(
    session: AsyncSession, raw_uuid: str, limite: int = 50, avant: int | None = None
) -> dict[str, Any]:
    """``GET /serveur/gigots/{uuid}/journal`` : du plus récent au plus ancien."""
    joueur = await _joueur(session, normalize_uuid(raw_uuid))
    query = select(GigotOperation).where(GigotOperation.user_id == joueur.user_id)
    if avant is not None:
        query = query.where(GigotOperation.id < avant)
    rows = (await session.scalars(query.order_by(GigotOperation.id.desc()).limit(limite))).all()
    return {
        "operations": [
            {
                "id": row.id,
                "operation": row.operation,
                "sens": row.sens,
                "montant": row.montant,
                "solde_apres": row.solde_apres,
                "raison": row.raison,
                "detail": row.detail,
                "serveur": row.serveur,
                "cree_le": _iso(row.cree_le),
            }
            for row in rows
        ]
    }
