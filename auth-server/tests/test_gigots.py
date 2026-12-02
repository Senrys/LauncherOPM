# ruff: noqa: F811 — les fixtures de test_yggdrasil, importées, sont redéfinies en paramètres
"""Les Gigots en jeu — contrat Gigots v1 (``/api/v1/serveur/gigots``, ``/api/v1/game/gigots``).

Ce qu'on vérifie :

- la clé du serveur de jeu : absente, fausse, routes fermées sans configuration ;
- solde, débit, crédit, journal ; ``NULL`` vaut 0 ;
- le solde ne passe jamais sous zéro (409 ``solde_insuffisant``, rien n'est retiré) ;
- une opération rejouée n'est appliquée qu'une fois ; la même clé pour autre
  chose est un conflit ;
- joueur non lié, compte suspendu, requêtes invalides ;
- la lecture du joueur (jeton de jeu) et le solde dans le profil.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from opm_auth import db
from opm_auth.config import get_settings
from opm_auth.models import Ban, GigotOperation, User, utcnow
from opm_auth.routers import serveur as serveur_routes
from sqlalchemy import select, update

from tests.test_yggdrasil import (  # noqa: F401 — fixtures et raccourcis partagés
    API_PREFIX,
    app,
    client,
    create_player,
    launcher_session,
)

KEY = "k" * 40
UUID = "4f2a9c81b0e64d7e8b1c2d3e4f5a6b7c"
URL = f"{API_PREFIX}/serveur/gigots/{UUID}"
HEADERS = {"X-OPM-Cle-Serveur": KEY, "X-OPM-Serveur": "jeu-principal"}


@pytest.fixture(autouse=True)
def server_key(app: FastAPI, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(get_settings(), "game_server_keys", f"trop-courte,{KEY}")
    app.include_router(serveur_routes.router, prefix=API_PREFIX)


async def set_gigots(player_id: int, value: int | None) -> None:
    async with db.get_sessionmaker()() as session:
        await session.execute(update(User).where(User.id == player_id).values(gigot=value))
        await session.commit()


async def operations() -> list[GigotOperation]:
    async with db.get_sessionmaker()() as session:
        return list(
            (await session.scalars(select(GigotOperation).order_by(GigotOperation.id))).all()
        )


def body(operation: str = "op-1", montant: int = 100, **extra: Any) -> dict[str, Any]:
    return {"operation": operation, "montant": montant, "raison": "opmcustom:achat", **extra}


async def test_cle_absente_fausse_ou_non_configuree(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    await create_player()
    r = await client.get(URL)
    assert r.status_code == 401 and r.json()["erreur"] == "cle_invalide"
    r = await client.get(URL, headers={"X-OPM-Cle-Serveur": "trop-courte"})
    assert r.status_code == 401
    monkeypatch.setattr(get_settings(), "game_server_keys", "")
    r = await client.get(URL, headers=HEADERS)
    assert r.status_code == 503 and r.json()["erreur"] == "indisponible"


async def test_solde_debit_credit_journal(client: AsyncClient) -> None:
    player = await create_player()
    r = await client.get(URL, headers=HEADERS)
    assert r.status_code == 200
    assert r.json() == {"uuid": UUID, "pseudo": "MelodiaMC", "solde": 0}

    await set_gigots(player.id, 500)
    r = await client.post(
        f"{URL}/debit", headers=HEADERS, json=body(detail="Tricorne (cosmétique)")
    )
    assert r.json() == {"operation": "op-1", "solde": 400, "deja_faite": False}
    r = await client.post(
        f"{URL}/credit", headers=HEADERS, json=body("op-2", 30, raison="opmcustom:remboursement")
    )
    assert r.json() == {"operation": "op-2", "solde": 430, "deja_faite": False}

    # UUID avec tirets, accepté et normalisé.
    dashed = f"{UUID[:8]}-{UUID[8:12]}-{UUID[12:16]}-{UUID[16:20]}-{UUID[20:]}"
    r = await client.get(f"{API_PREFIX}/serveur/gigots/{dashed.upper()}/journal", headers=HEADERS)
    ops = r.json()["operations"]
    assert [o["operation"] for o in ops] == ["op-2", "op-1"]
    assert ops[1]["sens"] == "debit" and ops[1]["solde_apres"] == 400
    assert ops[1]["detail"] == "Tricorne (cosmétique)" and ops[1]["serveur"] == "jeu-principal"
    assert ops[0]["cree_le"].endswith("Z")
    r = await client.get(f"{URL}/journal?limite=1&avant={ops[0]['id']}", headers=HEADERS)
    assert [o["operation"] for o in r.json()["operations"]] == ["op-1"]


async def test_solde_insuffisant_rien_n_est_retire(client: AsyncClient) -> None:
    player = await create_player()
    await set_gigots(player.id, None)
    r = await client.post(f"{URL}/debit", headers=HEADERS, json=body(montant=1))
    assert r.status_code == 409
    assert r.json()["erreur"] == "solde_insuffisant" and r.json()["solde"] == 0
    await set_gigots(player.id, 50)
    r = await client.post(f"{URL}/debit", headers=HEADERS, json=body(montant=51))
    assert r.status_code == 409 and r.json()["solde"] == 50
    assert await operations() == []
    assert (await client.get(URL, headers=HEADERS)).json()["solde"] == 50


async def test_operation_rejouee_une_seule_fois(client: AsyncClient) -> None:
    player = await create_player()
    await set_gigots(player.id, 300)
    first = await client.post(f"{URL}/debit", headers=HEADERS, json=body())
    again = await client.post(f"{URL}/debit", headers=HEADERS, json=body())
    assert first.json()["deja_faite"] is False
    assert again.status_code == 200 and again.json() == {
        "operation": "op-1",
        "solde": 200,
        "deja_faite": True,
    }
    assert len(await operations()) == 1
    # Même clé, autre montant ou autre sens : conflit, rien ne change.
    r = await client.post(f"{URL}/debit", headers=HEADERS, json=body(montant=5))
    assert r.status_code == 409 and r.json()["erreur"] == "operation_conflit"
    r = await client.post(f"{URL}/credit", headers=HEADERS, json=body())
    assert r.status_code == 409
    assert (await client.get(URL, headers=HEADERS)).json()["solde"] == 200


async def test_meme_cle_pour_un_autre_joueur(client: AsyncClient) -> None:
    await create_player()
    await create_player(email="b@exemple.fr", name="Autre", mc_uuid="a" * 32, mc_name="AutreMC")
    await client.post(f"{URL}/credit", headers=HEADERS, json=body())
    r = await client.post(
        f"{API_PREFIX}/serveur/gigots/{'a' * 32}/credit", headers=HEADERS, json=body()
    )
    assert r.status_code == 409 and r.json()["erreur"] == "operation_conflit"


async def test_joueur_non_lie_et_compte_bloque(client: AsyncClient) -> None:
    r = await client.get(URL, headers=HEADERS)
    assert r.status_code == 404 and r.json()["erreur"] == "joueur_non_lie"
    player = await create_player()
    async with db.get_sessionmaker()() as session:
        session.add(Ban(user_id=player.id, reason="test", until=utcnow() + timedelta(days=1)))
        await session.commit()
    r = await client.post(f"{URL}/credit", headers=HEADERS, json=body())
    assert r.status_code == 423 and r.json()["erreur"] == "compte_bloque"
    assert (await client.get(URL, headers=HEADERS)).status_code == 200


@pytest.mark.parametrize(
    "payload",
    [
        {"operation": "op 1", "montant": 1, "raison": "x"},
        {"operation": "op", "montant": 0, "raison": "x"},
        {"operation": "op", "montant": 1_000_001, "raison": "x"},
        {"operation": "op", "montant": True, "raison": "x"},
        {"operation": "op", "montant": "10", "raison": "x"},
        {"operation": "op", "montant": 1, "raison": ""},
        {"operation": "op", "montant": 1, "raison": "x", "detail": "d" * 201},
        {"operation": "o" * 65, "montant": 1, "raison": "x"},
    ],
)
async def test_requetes_invalides(client: AsyncClient, payload: dict[str, Any]) -> None:
    await create_player()
    r = await client.post(f"{URL}/debit", headers=HEADERS, json=payload)
    assert r.status_code == 400 and r.json()["erreur"] == "requete_invalide"


async def test_uuid_et_parametres_illisibles(client: AsyncClient) -> None:
    await create_player()
    r = await client.get(f"{API_PREFIX}/serveur/gigots/pas-un-uuid", headers=HEADERS)
    assert r.status_code == 400
    r = await client.get(f"{URL}/journal?limite=500", headers=HEADERS)
    assert r.status_code == 400
    r = await client.post(f"{URL}/debit", headers=HEADERS, content=b"{pas du json")
    assert r.status_code == 400


async def test_lecture_par_le_joueur(app: FastAPI, client: AsyncClient) -> None:
    player = await create_player()
    await set_gigots(player.id, 1240)
    opened = await launcher_session(app, client, player)
    r = await client.get(
        f"{API_PREFIX}/game/gigots", headers={"Authorization": f"Bearer {opened['accessToken']}"}
    )
    assert r.status_code == 200
    assert r.json() == {"solde": 1240, "page_achat": "https://onepieceminecraft.fr/?boutique=1"}
    assert (await client.get(f"{API_PREFIX}/game/gigots")).status_code == 401
