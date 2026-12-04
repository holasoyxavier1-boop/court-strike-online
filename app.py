"""
COURT STRIKE 2v2 — Servidor Multijugador Online (Salas Privadas)
Backend en Python con Flask + Flask-SocketIO (arquitectura Host-Authoritative).

Ejecución en PyCharm (Windows):
  1. Instala dependencias: pip install -r requirements.txt
  2. Haz clic derecho en app.py -> Run 'app' (o ejecuta: python app.py)
  3. Abre http://localhost:5000 en tu navegador.
"""

import os
import random
import string
import time
from typing import Dict, Any, Optional

from flask import Flask, render_template, request
from flask_socketio import SocketIO, emit, join_room, leave_room

app = Flask(__name__, template_folder="templates", static_folder="static")
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY", "court-strike-2v2-secret-key")

# async_mode="threading" + simple-websocket es 100% estable en Windows (Python 3.9 - 3.13)
# y soporta WebSockets reales de baja latencia sin necesitar compilador C++ ni eventlet.
socketio = SocketIO(
    app,
    cors_allowed_origins="*",
    async_mode="threading",
    ping_interval=10,
    ping_timeout=25,
)

# Letras claras sin caracteres confusos (sin O, 0, I, 1)
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

# Estado en memoria de todas las salas activas
# rooms[code] = {
#   "code": "ABCD",
#   "host_sid": "...",
#   "status": "lobby" | "playing",
#   "created_at": float,
#   "settings": {
#       "mode": "2v2" | "1v1",
#       "targetPoints": 15 | 25,
#       "difficulty": "beginner" | "competitive" | "legend",
#       "schools": [0, 2],
#       "starter1v1": [0, 0],
#       "devPair": [[0, 2], [0, 1]],
#       "devSolo": [0, 2],
#       "devUnlocked": False,
#   },
#   "players": {
#       sid: {
#           "sid": sid,
#           "name": "Jugador",
#           "slot": 0..3,  # 0=Eq1 Del, 1=Eq1 Zag, 2=Eq2 Del, 3=Eq2 Zag (en 1v1: 0 y 1)
#           "ready": bool,
#           "isHost": bool,
#       }
#   }
# }
rooms: Dict[str, Dict[str, Any]] = {}
sid_to_room: Dict[str, str] = {}


def generate_room_code() -> str:
    """Genera un código único de 4 caracteres."""
    for _ in range(1000):
        code = "".join(random.choices(CODE_ALPHABET, k=4))
        if code not in rooms:
            return code
    return "".join(random.choices(CODE_ALPHABET, k=5))


def max_slots_for_mode(mode: str) -> int:
    return 2 if mode == "1v1" else 4


def find_first_free_slot(room: Dict[str, Any], preferred_order=None) -> Optional[int]:
    max_slots = max_slots_for_mode(room["settings"]["mode"])
    occupied = {p["slot"] for p in room["players"].values()}
    order = preferred_order if preferred_order else (
        [0, 1] if max_slots == 2 else [0, 2, 1, 3]
    )
    for slot in order:
        if 0 <= slot < max_slots and slot not in occupied:
            return slot
    return None


def serialize_room(room: Dict[str, Any]) -> Dict[str, Any]:
    """Serializa la sala en un diccionario limpio para enviar a los clientes."""
    return {
        "code": room["code"],
        "hostSid": room["host_sid"],
        "status": room["status"],
        "settings": room["settings"],
        "players": sorted(
            [
                {
                    "sid": p["sid"],
                    "name": p["name"],
                    "slot": p["slot"],
                    "ready": p["ready"],
                    "isHost": p["sid"] == room["host_sid"],
                }
                for p in room["players"].values()
            ],
            key=lambda x: x["slot"],
        ),
    }


def sanitize_name(raw_name: Any, fallback: str = "Jugador") -> str:
    name = str(raw_name or "").strip()[:16]
    return name if name else fallback


def remove_player_from_room(sid: str, reason: str = "left") -> None:
    """Maneja salida o desconexión de un jugador sin congelar ni crashear la sala."""
    code = sid_to_room.pop(sid, None)
    if not code or code not in rooms:
        return

    room = rooms[code]
    player = room["players"].pop(sid, None)
    if not player:
        return

    try:
        leave_room(code, sid=sid)
    except Exception:
        pass

    was_host = room["host_sid"] == sid

    # Si la sala quedó vacía, limpiarla
    if not room["players"]:
        rooms.pop(code, None)
        return

    if was_host:
        if room["status"] == "playing":
            # Si el Host se desconectó en pleno partido, notificamos a todos y devolvemos al lobby
            # transfiriendo el rol de Host a otro jugador para que puedan seguir jugando.
            next_host_sid = next(iter(room["players"]))
            room["host_sid"] = next_host_sid
            room["status"] = "lobby"
            for p in room["players"].values():
                p["ready"] = p["sid"] == next_host_sid
            socketio.emit(
                "host_disconnected",
                {
                    "message": f"El anfitrión ({player['name']}) se desconectó. Se transfirió el rol de Host.",
                    "room": serialize_room(room),
                },
                to=code,
            )
            socketio.emit("room_updated", serialize_room(room), to=code)
        else:
            # En lobby simplemente transferimos el Host al siguiente jugador
            next_host_sid = next(iter(room["players"]))
            room["host_sid"] = next_host_sid
            room["players"][next_host_sid]["ready"] = True
            socketio.emit(
                "room_notice",
                {"message": f"{player['name']} salió. Nuevo anfitrión asignado."},
                to=code,
            )
            socketio.emit("room_updated", serialize_room(room), to=code)
    else:
        if room["status"] == "playing":
            # Un cliente se desconectó durante el partido: la IA toma su lugar automáticamente
            socketio.emit(
                "player_disconnected_in_match",
                {
                    "sid": sid,
                    "name": player["name"],
                    "slot": player["slot"],
                    "room": serialize_room(room),
                },
                to=code,
            )
        else:
            socketio.emit(
                "room_notice",
                {"message": f"{player['name']} salió de la sala."},
                to=code,
            )
            socketio.emit("room_updated", serialize_room(room), to=code)


# =========================================================================
# RUTAS HTTP
# =========================================================================
@app.route("/")
def index():
    return render_template("index.html")


@app.route("/health")
def health():
    return {"status": "ok", "rooms": len(rooms)}


# =========================================================================
# EVENTOS SOCKET.IO — LOBBY Y SALAS
# =========================================================================
@socketio.on("connect")
def on_connect():
    emit("connected", {"sid": request.sid})


@socketio.on("disconnect")
def on_disconnect():
    remove_player_from_room(request.sid, reason="disconnect")


@socketio.on("create_room")
def on_create_room(data):
    sid = request.sid
    # Si ya estaba en una sala previa, sacarlo limpiamente primero
    if sid in sid_to_room:
        remove_player_from_room(sid, reason="switch")

    data = data or {}
    name = sanitize_name(data.get("name"), "Host")
    mode = "1v1" if data.get("mode") == "1v1" else "2v2"
    target_points = 25 if int(data.get("targetPoints", 15)) == 25 else 15
    difficulty = data.get("difficulty", "competitive")
    if difficulty not in ("beginner", "competitive", "legend"):
        difficulty = "competitive"

    schools = data.get("schools", [0, 2])
    if not isinstance(schools, list) or len(schools) != 2:
        schools = [0, 2]

    dev_unlocked = bool(data.get("devUnlocked", False))
    code = generate_room_code()

    room = {
        "code": code,
        "host_sid": sid,
        "status": "lobby",
        "created_at": time.time(),
        "settings": {
            "mode": mode,
            "targetPoints": target_points,
            "difficulty": difficulty,
            "schools": [int(schools[0]), int(schools[1])],
            "starter1v1": list(data.get("starter1v1", [0, 0])),
            "devPair": list(data.get("devPair", [[0, 2], [0, 1]])),
            "devSolo": list(data.get("devSolo", [0, 2])),
            "devUnlocked": dev_unlocked,
        },
        "players": {
            sid: {
                "sid": sid,
                "name": name,
                "slot": 0,
                "ready": True,
                "isHost": True,
            }
        },
    }

    rooms[code] = room
    sid_to_room[sid] = code
    join_room(code)

    emit("room_joined", {"sid": sid, "room": serialize_room(room)})


@socketio.on("join_room_code")
def on_join_room_code(data):
    sid = request.sid
    data = data or {}
    code = str(data.get("code", "")).strip().upper()
    name = sanitize_name(data.get("name"), "Jugador")

    if not code or code not in rooms:
        emit("room_error", {"message": f"No existe ninguna sala con el código '{code}'."})
        return

    room = rooms[code]
    if room["status"] == "playing":
        emit("room_error", {"message": "El partido en esta sala ya está en curso. Espera a que termine el set."})
        return

    if sid in sid_to_room and sid_to_room[sid] != code:
        remove_player_from_room(sid, reason="switch")

    if sid not in room["players"]:
        free_slot = find_first_free_slot(room)
        if free_slot is None:
            emit("room_error", {"message": "La sala está llena."})
            return
        room["players"][sid] = {
            "sid": sid,
            "name": name,
            "slot": free_slot,
            "ready": False,
            "isHost": False,
        }
        sid_to_room[sid] = code
        join_room(code)

    # Si un jugador con DEV SQUAD desbloqueado se une, habilitamos el desbloqueo en la sala
    if data.get("devUnlocked"):
        room["settings"]["devUnlocked"] = True

    serialized = serialize_room(room)
    emit("room_joined", {"sid": sid, "room": serialized})
    socketio.emit("room_updated", serialized, to=code)


@socketio.on("leave_room_online")
def on_leave_room_online():
    remove_player_from_room(request.sid, reason="left")
    emit("room_left", {"ok": True})


@socketio.on("update_lobby_settings")
def on_update_lobby_settings(data):
    sid = request.sid
    code = sid_to_room.get(sid)
    if not code or code not in rooms:
        return

    room = rooms[code]
    data = data or {}
    is_host = room["host_sid"] == sid
    player = room["players"].get(sid)
    if not player:
        return

    settings = room["settings"]

    # Solo el Host cambia modo, puntos y dificultad de bots
    if is_host and room["status"] == "lobby":
        if "mode" in data and data["mode"] in ("1v1", "2v2"):
            old_mode = settings["mode"]
            new_mode = data["mode"]
            if old_mode != new_mode:
                settings["mode"] = new_mode
                # Reasignar slots si se cambia entre 2v2 y 1v1
                if new_mode == "1v1":
                    # Mantener solo los primeros 2 jugadores en slots 0 y 1;
                    # si hubiera más de 2, mover excedentes no es posible en 1v1, así que bloqueamos si hay >2
                    if len(room["players"]) > 2:
                        settings["mode"] = "2v2"
                        emit("room_error", {"message": "Hay más de 2 jugadores en la sala; no se puede cambiar a 1v1."})
                    else:
                        for idx, p in enumerate(room["players"].values()):
                            p["slot"] = idx
                else:
                    # 1v1 -> 2v2: slot 0 -> Eq1 Del (0), slot 1 -> Eq2 Del (2)
                    for p in room["players"].values():
                        if p["slot"] == 1:
                            p["slot"] = 2

        if "targetPoints" in data:
            settings["targetPoints"] = 25 if int(data["targetPoints"]) == 25 else 15

        if "difficulty" in data and data["difficulty"] in ("beginner", "competitive", "legend"):
            settings["difficulty"] = data["difficulty"]

    # Escuelas y personajes: el Host puede cambiar ambos equipos; los clientes pueden cambiar el de su propio equipo
    my_team = 0 if (
        (settings["mode"] == "1v1" and player["slot"] == 0)
        or (settings["mode"] == "2v2" and player["slot"] in (0, 1))
    ) else 1

    if "devUnlocked" in data and data["devUnlocked"]:
        settings["devUnlocked"] = True

    if "teamSchool" in data and isinstance(data["teamSchool"], dict):
        t_idx = int(data["teamSchool"].get("team", -1))
        s_idx = int(data["teamSchool"].get("school", 0))
        if t_idx in (0, 1) and (is_host or t_idx == my_team):
            settings["schools"][t_idx] = s_idx

    if "starter1v1" in data and isinstance(data["starter1v1"], dict):
        t_idx = int(data["starter1v1"].get("team", -1))
        val = int(data["starter1v1"].get("val", 0))
        if t_idx in (0, 1) and (is_host or t_idx == my_team):
            settings["starter1v1"][t_idx] = val

    if "devPair" in data and isinstance(data["devPair"], dict):
        t_idx = int(data["devPair"].get("team", -1))
        pair = data["devPair"].get("pair")
        if t_idx in (0, 1) and isinstance(pair, list) and len(pair) == 2 and (is_host or t_idx == my_team):
            settings["devPair"][t_idx] = [int(pair[0]), int(pair[1])]

    if "devSolo" in data and isinstance(data["devSolo"], dict):
        t_idx = int(data["devSolo"].get("team", -1))
        val = int(data["devSolo"].get("val", 0))
        if t_idx in (0, 1) and (is_host or t_idx == my_team):
            settings["devSolo"][t_idx] = val

    socketio.emit("room_updated", serialize_room(room), to=code)


@socketio.on("select_slot")
def on_select_slot(data):
    sid = request.sid
    code = sid_to_room.get(sid)
    if not code or code not in rooms:
        return
    room = rooms[code]
    if room["status"] != "lobby":
        return

    target_slot = int((data or {}).get("slot", -1))
    max_slots = max_slots_for_mode(room["settings"]["mode"])
    if target_slot < 0 or target_slot >= max_slots:
        return

    occupied = {p["slot"]: psid for psid, p in room["players"].items()}
    if target_slot in occupied and occupied[target_slot] != sid:
        emit("room_error", {"message": "Ese lugar ya está ocupado por otro jugador."})
        return

    room["players"][sid]["slot"] = target_slot
    socketio.emit("room_updated", serialize_room(room), to=code)


@socketio.on("toggle_ready")
def on_toggle_ready():
    sid = request.sid
    code = sid_to_room.get(sid)
    if not code or code not in rooms:
        return
    room = rooms[code]
    if room["status"] != "lobby" or sid not in room["players"]:
        return

    if sid == room["host_sid"]:
        room["players"][sid]["ready"] = True
    else:
        room["players"][sid]["ready"] = not room["players"][sid]["ready"]
    socketio.emit("room_updated", serialize_room(room), to=code)


@socketio.on("start_online_match")
def on_start_online_match():
    sid = request.sid
    code = sid_to_room.get(sid)
    if not code or code not in rooms:
        return
    room = rooms[code]
    if room["host_sid"] != sid:
        emit("room_error", {"message": "Solo el anfitrión puede iniciar el partido."})
        return

    # Verificar que los clientes estén listos (si hay más de 1 jugador)
    unready = [
        p["name"]
        for psid, p in room["players"].items()
        if psid != room["host_sid"] and not p["ready"]
    ]
    if unready:
        emit(
            "room_error",
            {"message": f"Falta marcar 'Listo': {', '.join(unready)}"},
        )
        return

    room["status"] = "playing"
    serialized = serialize_room(room)
    socketio.emit("match_started", serialized, to=code)


@socketio.on("return_to_lobby")
def on_return_to_lobby():
    sid = request.sid
    code = sid_to_room.get(sid)
    if not code or code not in rooms:
        return
    room = rooms[code]
    if room["host_sid"] != sid:
        return
    room["status"] = "lobby"
    for psid, p in room["players"].items():
        p["ready"] = psid == room["host_sid"]
    serialized = serialize_room(room)
    socketio.emit("returned_to_lobby", serialized, to=code)
    socketio.emit("room_updated", serialized, to=code)


@socketio.on("rematch_online")
def on_rematch_online():
    sid = request.sid
    code = sid_to_room.get(sid)
    if not code or code not in rooms:
        return
    room = rooms[code]
    if room["host_sid"] != sid:
        return
    room["status"] = "playing"
    socketio.emit("match_started", serialize_room(room), to=code)


# =========================================================================
# EVENTOS SOCKET.IO — SINCRONIZACIÓN EN TIEMPO REAL (HOST-AUTHORITATIVE)
# =========================================================================
@socketio.on("player_input")
def on_player_input(data):
    """Un cliente envía su estado de teclado/ratón al Host de la sala."""
    sid = request.sid
    code = sid_to_room.get(sid)
    if not code or code not in rooms:
        return
    room = rooms[code]
    if room["status"] != "playing" or sid == room["host_sid"]:
        return

    player = room["players"].get(sid)
    if not player:
        return

    # Reenviamos el input únicamente al Host con el slot autoritativo del jugador
    payload = data or {}
    payload["slot"] = player["slot"]
    payload["sid"] = sid
    socketio.emit("remote_input", payload, to=room["host_sid"])


@socketio.on("host_state")
def on_host_state(snapshot):
    """El Host envía el snapshot del estado físico y eventos a todos los clientes."""
    sid = request.sid
    code = sid_to_room.get(sid)
    if not code or code not in rooms:
        return
    room = rooms[code]
    if room["host_sid"] != sid or room["status"] != "playing":
        return

    # Broadcast a toda la sala excepto al propio Host
    emit("state_snapshot", snapshot, to=code, include_self=False)


@socketio.on("ping_check")
def on_ping_check(client_ts):
    emit("pong_check", client_ts)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    print("=" * 62)
    print("  COURT STRIKE 2v2 — SERVIDOR MULTIJUGADOR ONLINE LISTO")
    print(f"  Abre en tu navegador: http://localhost:{port}")
    print("  Comparte con amigos usando Cloudflare Tunnel o ngrok")
    print("=" * 62)
    socketio.run(
        app,
        host="0.0.0.0",
        port=port,
        debug=False,
        allow_unsafe_werkzeug=True,
    )
