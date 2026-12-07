# pixel-factory

Visualiza la sesión principal y los subagentes de Claude Code como una fábrica pixel art: cada agente es un operador
en su zona (laboratorio, ensamblaje o control de calidad), cada herramienta cambia su animación y cada delegación
envía un paquete por la cinta. Las sesiones cambian de zona según lo que hacen: editan en ensamblaje, prueban en
control de calidad y leen o esperan en el laboratorio. Cada operador lleva delante su ticket (sacado de la rama o de
su PR), con enlaces al ticket y a sus PRs. Debajo, el registro de cada sesión muestra su log real (tus prompts, el texto de
Claude y cada herramienta), sus tareas y sus procesos en segundo plano.

## Instalación

```text
/plugin marketplace add fxgal/claude-plugins
/plugin install pixel-factory@fxgal-plugins
```

Requiere Node 18 o superior. No tiene dependencias: React va incluido en el plugin (`assets/vendor`, con sus hashes).

## Uso

- **En vivo (Claude Code):** pide a Claude «abre la fábrica pixel» o invoca `/pixel-factory:pixel-factory-agents`.
  Lanza el bridge local en segundo plano y te pasa una URL `http://localhost:4321/#t=…`. Desde el panel puedes:
  - enviar una orden a cualquier sesión o subagente, con autocompletado de sus skills al escribir `/`;
  - aprobar o denegar permisos (APROBAR LOTE / DENEGAR);
  - responder preguntas de selección (`AskUserQuestion`) y las preguntas que Claude deja escritas al final del turno
    (con o sin opciones numeradas): tu respuesta despierta a la sesión aunque ya esté parada;
  - detener la línea.
- **Replay (Claude Web / Desktop):** la skill genera un artifact de React a partir de una plantilla fija, inyectando
  solo los eventos JSON. Con el array vacío reproduce una demo.
- **HTML para compartir:** `local-bridge.mjs --export eventos.json --out fabrica.html` genera un fichero autónomo sin
  red; quita el texto libre y se cancela si encuentra algo con forma de secreto.

Los hooks del plugin no hacen nada mientras el bridge no esté en marcha. Si nadie tiene el panel abierto, los
permisos y las preguntas van directos a la terminal.

## Seguridad

- **Red:** el bridge escucha solo en `127.0.0.1` y comprueba las cabeceras `Host` y `Origin`.
- **Token:** exige uno aleatorio por ejecución, que viaja en el fragmento de la URL y en una cabecera, nunca en la query.
- **Decisiones y órdenes:** van firmadas con HMAC, en ficheros `0600` dentro de `~/.claude/pixel-factory`.
- **Datos:** de los logs solo salen metadatos; nunca contenidos de ficheros, salidas de herramientas ni tus prompts.

Detalles completos en [`skills/pixel-factory-agents/SKILL.md`](skills/pixel-factory-agents/SKILL.md).

## Licencia

MIT. React 18.3.1 (MIT) va incluido en `assets/vendor` con su licencia.
