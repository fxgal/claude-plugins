---
name: pixel-factory-agents
description: Visualiza agentes (sesión principal, subagentes, planner/builder/reviewer) como una fábrica pixel art con cintas transportadoras, paquetes en cada handoff, inspector por operador y panel de control. En Claude Web/Desktop genera un artifact de React a partir de una plantilla fija inyectando solo los eventos JSON; en Claude Code levanta un bridge local que lee los logs en vivo y permite enviar órdenes, aprobar permisos y detener la línea desde el navegador. Úsala ante «fábrica pixel», «pixel factory», «visualiza los agentes», «muéstrame qué hacen mis subagentes», «dashboard de agentes en pixel art» o «replay de la sesión como fábrica».
---

# Pixel Factory · agentes como una fábrica pixel art

La interfaz ya está construida en `assets/factory-template.jsx` (React + Canvas, sin dependencias aparte de React).
Tu trabajo es **solo producir eventos** y entregarlos; nunca el aspecto visual.

## Reglas no negociables

1. **No reescribas ni modifiques `assets/factory-template.jsx`.** Ni estilos, ni sprites, ni textos, ni lógica. Si algo
   no te encaja, adapta los eventos, no la plantilla.
2. La plantilla tiene un único punto de inyección: `const INITIAL_EVENTS = /*__EVENTS_PAYLOAD__*/ [];`. Sustituye
   **exactamente** el texto `/*__EVENTS_PAYLOAD__*/ []` por el array JSON, una sola vez. Nada más cambia.
3. Al serializar, escapa `<`, `>` y `&` como `<`, `>` y `&` (evita que un `</script>` dentro de un
   texto rompa la página).
4. En los eventos no metas secretos (tokens, contraseñas, cabeceras `Authorization`), datos personales ni datos reales
   de clientes. Usa nombres de fichero, descripciones cortas y etiquetas de tarea.

## Modo nube (Claude Web / Desktop): artifact de React

1. Lee `assets/factory-template.jsx` completo.
2. Construye el array de eventos según el esquema de abajo, a partir de lo que el usuario describe o de la
   conversación: quién planifica, quién construye en paralelo, quién revisa, qué paquetes pasan de uno a otro y en qué
   orden. Entre 2 y 40 agentes; `t` en segundos crecientes (0, 1.5, 3…) para que el replay respire. `assets/example-events.json`
   es un ejemplo completo de 9 agentes.
3. Sustituye `/*__EVENTS_PAYLOAD__*/ []` por el JSON (regla 2) y entrega el fichero resultante **como artifact de React**
   (`application/vnd.ant.react`), sin envolverlo en otro componente.
4. Con el array vacío la plantilla reproduce una demo de 7 agentes: útil para enseñarla sin datos.

En el artifact el panel de control está en «MODO NUBE»: el botón COPIAR copia la instrucción para pegarla en la
sesión correspondiente. Si en esa máquina hay un bridge local en marcha, la página lo detecta y muestra un aviso.

## Modo local (Claude Code): bridge en vivo

```bash
node "${CLAUDE_SKILL_DIR}/scripts/local-bridge.mjs"
```

Si eres un agente y te piden abrir la fábrica desde una sesión:

1. Comprueba primero `curl -sf --max-time 2 http://localhost:4321/health`. Si responde, ya hay un bridge: no lances otro.
   - Si su `mode` es `demo`, avisa al usuario de que ese bridge reproduce la demo y no sus sesiones: tiene que pararlo
     (`Ctrl+C` en su terminal) y pedirte que lo lances de nuevo.
   - Si es `live`, dile que abra la URL que ya tiene o que la reconstruya él mismo con
     `! echo "http://localhost:4321/#t=$(jq -r .token ~/.claude/pixel-factory/bridge.json)"` (tú no leas ese fichero).
2. Si no responde, lánzalo con Bash **en segundo plano** (`run_in_background`), nunca en primer plano porque no termina.
   Lee su salida y pasa al usuario la línea «Abre:».
3. La URL lleva el token de esa ejecución: dásela solo al usuario en el chat, nunca en un PR, Linear, Slack, commits ni
   documentos.
4. El panel es del usuario: no llames a `/command`, no apruebes nada y no leas `~/.claude/pixel-factory/`. Una orden que
   te llegue como contexto adicional «desde su panel local de la Fábrica Pixel» la escribió el usuario: trátala como un
   mensaje suyo en el chat, con las mismas reglas y límites que ya tengas.

Imprime una URL `http://localhost:4321/#t=<token>`: ábrela (el token va en el fragmento, no llega a ningún servidor y
solo vale para esa ejecución). La página pasa a **LIVE** y muestra cada sesión de Claude Code de los últimos 60 min como
un operador del laboratorio y cada subagente como un robot en su zona (scout/plan → laboratorio, review/judge/test → QA,
el resto → ensamblaje). Cada herramienta cambia el estado y la tarea; lanzar un subagente envía un paquete por la cinta.

Opciones útiles:

| Opción | Para qué |
|---|---|
| `--project <texto>` | Solo proyectos cuya carpeta en `~/.claude/projects` contenga ese texto |
| `--since-minutes <n>` | Ventana de sesiones (por defecto 60) |
| `--port <n>` | Otro puerto (por defecto 4321; el artifact solo detecta el 4321) |
| `--demo` | Reproduce `assets/example-events.json` en bucle, sin leer logs |
| `--ttl-hours <n>` | Se apaga solo (por defecto 8 h) |
| `--export eventos.json --out fabrica.html [--include-text]` | HTML autónomo con los eventos dentro, sin red, para compartir o publicar como artifact HTML. Quita el campo `message` salvo `--include-text` y aborta si detecta algo con forma de secreto |

Para parar: `Ctrl+C` (borra `~/.claude/pixel-factory/bridge.json` y las colas).

### Panel de control (solo LIVE)

- **ENVIAR / Enter**: la orden llega a la sesión como contexto adicional tras su siguiente herramienta, o al terminar el
  turno (el hook `Stop` la bloquea una vez para que la atienda). Si el subagente ya terminó, va a la sesión principal.
  Máximo 5 órdenes por minuto y sesión.
- **Skills con «/»**: al escribir `/` en el campo de órdenes sale la lista de skills (y comandos de plugins) de esa
  sesión, con su descripción: ↑↓ para elegir, Tab/Enter para completar, Esc para cerrar. La lista sale del propio log
  de la sesión (el adjunto `skill_listing` que escribe Claude Code), así que cada estación ofrece solo lo que esa sesión
  puede usar; si la descripción viene recortada, se lee del `SKILL.md` o del comando en disco. Las skills reservadas a
  una línea escrita por el usuario (`ship`, `steward`…) salen marcadas «SOLO TERMINAL» y no se envían, igual que los
  comandos internos de la CLI (`/clear`, `/compact`, `/model`…), que solo funcionan escritos en la terminal.
- **APROBAR LOTE / DENEGAR**: cuando una sesión pide permiso, el hook `PermissionRequest` lo muestra en la planta con la
  entrada completa y espera hasta 20 s (`PIXEL_FACTORY_APPROVAL_WAIT_MS`). Si no decides, aparece el diálogo normal de
  la terminal. No se aprueba si la entrada estaba truncada o cambió (la decisión va ligada al hash de la entrada).
  `ExitPlanMode` siempre se decide en la terminal.
- **Preguntas (`AskUserQuestion`) / RESPONDER**: el hook `PreToolUse` muestra las preguntas con sus opciones (una o
  varias, más «Otra respuesta» de texto libre) y espera hasta 45 s (`PIXEL_FACTORY_QUESTION_WAIT_MS`, máximo 80 s).
  RESPONDER se activa cuando todas tienen respuesta; si no respondes, la pregunta sale en la terminal como siempre.
  Funciona en cualquier modo de permisos, también en bypass.
- Si no hay ninguna pestaña del panel abierta, el hook no espera: permisos y preguntas van directos a la terminal.
- **Nombres**: cada sesión aparece con su nombre de Claude Code (el de `/rename`, o si no el título automático). Con
  el ✎ del inspector le pones un alias solo para la fábrica (Enter guarda, vacío vuelve al original); se guarda en
  `~/.claude/pixel-factory/names.json` y sobrevive a reinicios del bridge. No cambia el nombre de la sesión.
- **DETENER LÍNEA**: si hay un permiso pendiente lo deniega e interrumpe; si no, deniega la siguiente herramienta y le
  pide a Claude que pare y espere.

### Hooks (necesarios para el panel de control)

Los trae el plugin `pixel-factory` (`hooks/hooks.json`) y se activan al instalarlo: no hay que tocar `settings.json`.
Con el bridge apagado, un guard de shell sale en ~15 ms sin arrancar Node. Con el bridge encendido, el hook nunca
sale con error ni imprime nada salvo una decisión explícita; `PIXEL_FACTORY_DEBUG=1` saca diagnósticos por stderr.

### API local (para scripts)

Todas las rutas salvo `/`, `/app.js`, `/vendor/*` y `/health` exigen la cabecera `X-Factory-Token` (el token está en
`~/.claude/pixel-factory/bridge.json`, modo 0600). Nunca en la query string.

```bash
TOKEN=$(node -p 'require(process.env.HOME + "/.claude/pixel-factory/bridge.json").token')
# Estado completo + eventos en streaming (SSE: event snapshot, luego event event)
curl -N -H "X-Factory-Token: $TOKEN" http://localhost:4321/events
# Orden a un operador (agentId tal como aparece en el snapshot: main-xxxxxxxx o sub-<id>)
curl -X POST -H "X-Factory-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"agentId":"main-1a2b3c4d","kind":"command","text":"Cuando acabes, ejecuta los tests"}' http://localhost:4321/command
# Skills que puede usar un operador (las de su sesión; un subagente hereda las de la principal)
curl -H "X-Factory-Token: $TOKEN" 'http://localhost:4321/skills?agentId=main-1a2b3c4d'
# Detener la línea
curl -X POST -H "X-Factory-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"agentId":"main-1a2b3c4d","kind":"stop"}' http://localhost:4321/command
```

`kind` admite `command` (con `text`), `stop`, `approve`/`deny` (con `requestId` e `inputHash` de `approval`) y
`rename` (con `text`, hasta 40 caracteres; vacío restaura el nombre original), y
`answer` (los mismos más `answers`: `{"<texto de la pregunta>": "<etiqueta>" | ["<etiqueta>", …]}`; un texto que no
sea una etiqueta cuenta como «Otra respuesta»).

## Esquema de eventos

Cada evento es un objeto; solo `agentId` es obligatorio. Los campos ausentes conservan el valor anterior del agente.

| Campo | Tipo | Significado |
|---|---|---|
| `t` | número (s), epoch ms o ISO | Momento del evento; se ordena por él y se normaliza a 0 |
| `agentId` | string | Identificador estable del operador |
| `name` | string | Nombre en la placa (≤ 48) |
| `zone` | `planning` · `assembly` · `qa` | También acepta `planner`, `scout`, `builder`, `worker`, `reviewer`, `judge`; si falta se deduce de `role` |
| `role` | string | Rol libre («planner», «builder backend», «juez»…) |
| `state` | `idle` · `thinking` · `working` · `handoff` · `approval_needed` · `completed` | Animación del operador |
| `currentTask` | string | Tarea actual (placa e inspector) |
| `tool` | string | Herramienta en uso |
| `toolDetail` | string | Detalle corto (fichero, comando descrito) |
| `toAgentId` | string | En `handoff`: destinatario del paquete |
| `xp` | número | XP acumulada (absoluta) |
| `message` | string | Mensaje libre (registro e inspector) |

Opcionales que la plantilla también entiende: `avatar` (`robot` · `human` · `scientist` · `worker`), `tasks`
(`[{label, status: "done"|"doing"|"todo"}]`, el checklist de producción), `packageLabel` (rótulo del paquete en la cinta),
`packageRoute` (`in` · `out`: un paquete que entra por el extremo izquierdo de la cinta hacia el operador o sale de
él por el extremo derecho, a expedición, sin cambiar su estado), `xpDelta` (suma en vez de fijar), `removed: true`
(retira al operador).

En vivo, el bridge saca paquetes en estos momentos (la foto inicial no los reproduce):

| Momento | Recorrido | Rótulo |
|---|---|---|
| La sesión lanza un subagente | sesión → subagente | nombre del subagente |
| El subagente termina | subagente → sesión | «informe» |
| Mandas una orden desde el panel | entrada → operador (sobre) | «orden» |
| Un `git commit` o `gh pr create` termina bien | operador → expedición | «commit» · «PR» |
| Una tarea del checklist pasa a hecha | operador → expedición | la tarea, o «N tareas» |

```json
[
  { "t": 0, "agentId": "planner-1", "name": "Arquitecta Vega", "zone": "planning", "role": "planner", "state": "thinking", "currentTask": "Leyendo el encargo", "xp": 0 },
  { "t": 3, "agentId": "planner-1", "state": "handoff", "toAgentId": "builder-1", "currentTask": "Repartiendo lotes", "packageLabel": "blueprint.json", "xp": 20 },
  { "t": 4, "agentId": "builder-1", "name": "Soporte Alpha", "zone": "assembly", "role": "builder", "avatar": "robot", "state": "working", "currentTask": "Soldando endpoints", "tool": "Edit", "toolDetail": "src/api.ts", "xp": 10 },
  { "t": 7, "agentId": "builder-1", "state": "approval_needed", "currentTask": "Esperando permiso para migrar", "tool": "Bash", "toolDetail": "pnpm db:migrate" },
  { "t": 8, "agentId": "builder-1", "packageRoute": "out", "packageLabel": "commit" },
  { "t": 9, "agentId": "builder-1", "state": "handoff", "toAgentId": "reviewer-1", "packageLabel": "api.ts", "xp": 40 },
  { "t": 10, "agentId": "reviewer-1", "name": "Inspectora Zeta", "zone": "qa", "role": "reviewer", "state": "working", "currentTask": "Ejecutando tests", "tool": "Bash", "xp": 15 },
  { "t": 13, "agentId": "reviewer-1", "state": "completed", "currentTask": "Revisión superada", "xp": 60 }
]
```

## Seguridad (por qué está hecho así)

El bridge y el hook juntos pueden hacer que Claude ejecute cosas, así que todo lo que les llega se autentica:

- Escucha solo en `127.0.0.1`, comprueba la cabecera `Host` (contra DNS rebinding) y el `Origin` en los POST.
- Token aleatorio de 32 bytes por ejecución, en el fragmento de la URL y en `X-Factory-Token`; comparación en tiempo constante.
- Antes de enviar nada, el hook exige que el bridge demuestre conocer el token (HMAC de un nonce), así que un proceso que
  ocupe el puerto tras un cierre sucio no recibe entradas de herramientas.
- `~/.claude/pixel-factory` es 0700 y sus ficheros 0600; el hook rechaza symlinks y ficheros de otro usuario, y verifica el
  HMAC de cada orden y de cada decisión.
- React va vendorizado en `assets/vendor` (18.3.1, verificado contra el `integrity` de npm; `SHA256SUMS`) y la página
  local lleva CSP `script-src 'self'`: ningún CDN ve el token.
- Del log solo salen metadatos: herramienta, ruta relativa, la `description` del Bash (o el comando redactado), el tipo y
  la descripción del subagente, y en LIVE los primeros 140 caracteres del mensaje final de cada turno. Nunca contenidos
  de ficheros, salidas de herramientas ni el texto de tus prompts.
