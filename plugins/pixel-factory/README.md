# pixel-factory

Una bandeja de trabajo para tus sesiones de Claude Code, con piel de fábrica pixel art. Cada sesión y cada subagente
es una estación, colocada según si te necesita:

- **TE TOCA:** permisos, preguntas y turnos terminados, con lo más urgente y lo que más lleva esperando arriba.
- **EN PRODUCCIÓN:** lo que trabaja solo, con el reloj de las herramientas largas (tests, builds).
- **EN PAUSA:** lo que está parado.

Cada sesión lleva delante su ticket (sacado de la rama o de su PR), con enlace al ticket y a su PR con el estado de CI y
de review. Hay vista de planta y de tabla, atajos de teclado (`j`/`k`, `n` para la siguiente que te espera, `e` para
marcarla como hecha), avisos de escritorio cuando una sesión te necesita y no miras, y un panel HOY con el trabajo de
los agentes, cuánto te esperaron y cuánto tardas en responder. Debajo, el registro de cada sesión muestra su log real
(tus prompts, el texto de Claude y cada herramienta), sus tareas y sus procesos en segundo plano. La planta tiene su
zoom y el panel inferior su propio tamaño de letra (A− / A+).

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
  - aprobar o denegar permisos (APROBAR / DENEGAR);
  - responder preguntas de selección (`AskUserQuestion`) y las preguntas que Claude deja escritas al final del turno
    (con o sin opciones numeradas): tu respuesta despierta a la sesión aunque ya esté parada;
  - marcar como HECHA una respuesta que ya leíste, para que salga de TE TOCA;
  - detener una sesión.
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
  Las métricas del día son solo totales y los avisos de escritorio no llevan texto del chat.

Detalles completos en [`skills/pixel-factory-agents/SKILL.md`](skills/pixel-factory-agents/SKILL.md).

## Licencia

MIT. React 18.3.1 (MIT) va incluido en `assets/vendor` con su licencia.
