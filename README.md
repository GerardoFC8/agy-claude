# agy-gemini

Mod de [Claude Code](https://claude.com/claude-code) que trae **Gemini** a tus sesiones a través del CLI oficial de Google Antigravity (`agy`), con tu propia suscripción de Google AI. Claude puede pedirle cosas a Gemini, tú ves en vivo lo que Gemini está haciendo y siempre sabes cuánto te queda de los límites de 5 horas y semanal.

## Capturas

**App de escritorio**, junto a [claude-subagent-statusline](https://github.com/GerardoFC8/claude-subagent-statusline): la fila de Gemini va debajo de la barra de ese plugin, y abajo del cuadro de texto se ven los límites de Gemini.

![App de escritorio con claude-subagent-statusline y la fila de Gemini](docs/app-barra.png)

En la misma barra, junto a subagentes de Claude (Sonnet y Haiku) trabajando a la vez.

![Gemini junto a subagentes de Claude en la barra de claude-subagent-statusline](docs/app-subagentes.png)

**Terminal**, con `/gemini-statusline on`: la fila de Gemini aparece dentro de la status line, debajo de lo que ya mostraba.

![Fila de Gemini dentro de la status line de la terminal](docs/terminal-statusline.png)

**Panel `/gemini`**, con los límites de 5 horas y semanal y el historial de pedidos.

<img src="docs/panel-gemini.png" alt="Panel /gemini con los límites y el historial" width="320">

## Qué hace

- **Herramienta `mcp__agy-gemini__ask`** para que Claude consulte a Gemini: una segunda opinión, leer PDFs, imágenes o archivos largos (se le pasa la ruta), contexto enorme o **generar imágenes**. Devuelve la respuesta con el modelo, los tokens, la duración y el `conversation_id` para seguir la conversación.
- **Gemini trabajando, en vivo**: mientras un pedido está en curso aparece una fila `✦ Gemini …` con el modelo, el inicio del pedido, el paso actual (la herramienta que usa Gemini y su archivo, el razonamiento o la respuesta) y el tiempo. Cada sesión ve solo sus propios pedidos, como pasa con los subagentes. La fila se va sola al terminar.
- **Límites siempre a la vista**: la barra de estado muestra `Gemini 5h 98% · sem 99%`. Se consultan con `agy /usage`, que no gasta tokens, al iniciar, cada 5 minutos y después de cada pedido. Avisa con una notificación cuando alguno baja del 20 %.
- **Historial**: el panel `/gemini` guarda los últimos 100 pedidos (modelo, prompt, tokens, duración, estado, pasos). También registra las llamadas a `agy -p` que se hagan a mano desde Bash o PowerShell.

## Requisitos

- **Claude Code 2.1.331 o posterior** (en la terminal: `claude --version`; para actualizar: `claude update`).
- **Antigravity CLI** de Google instalado y en el `PATH` como `agy`, con sesión iniciada: corre `agy` una vez en una terminal y entra con tu cuenta de Google.
- **Node.js** en el `PATH`, solo si quieres la fila de Gemini dentro de tu status line de la terminal (ver más abajo).

## Instalar

En la terminal, dentro de Claude Code:

```
/plugin install agy-gemini --marketplace GerardoFC8/agy-claude
```

Responde `y` para agregar el catálogo y elige el alcance (usuario, para tenerlo en todas tus sesiones). Desde la línea de comandos es lo mismo:

```
claude plugin install agy-gemini --marketplace GerardoFC8/agy-claude
```

En la app de escritorio, donde `/plugin` no está disponible: botón **+** junto al cuadro de texto → **Plugins** → **Add marketplace** con `GerardoFC8/agy-claude` → **Add plugin**. Un mod instalado desde la terminal con alcance de usuario también se carga en la app.

## Uso

Pídeselo a Claude con tus palabras:

- "Pídele a Gemini una segunda opinión sobre `src/auth.ts`."
- "Que Gemini lea `informe.pdf` y me diga las conclusiones."
- "Genera con Gemini una imagen de un gato naranja en una ventana al atardecer."

Comandos:

| Comando | Qué hace |
| --- | --- |
| `/gemini` | Abre el panel con los límites y el historial (como widget compacto donde la app lo soporte). |
| `/gemini panel` | Abre siempre el panel completo. |
| `/gemini-uso` | Muestra los límites de 5 horas y semanal en texto. |
| `/gemini-statusline on` \| `off` | Pone o quita la fila de Gemini dentro de tu status line de la terminal. |

## Dónde aparece la fila de Gemini

| Dónde | Cómo se ve |
| --- | --- |
| **App de escritorio** | Sobre el cuadro de texto. Si otro mod ya dibuja ahí tu barra (por ejemplo, una status line con tus subagentes), la fila de Gemini va **debajo** de la suya, como un subagente más. |
| **Terminal, sin status line propia** | Sobre el cuadro de texto. |
| **Terminal, con `/gemini-statusline on`** | Dentro de tu status line, debajo de lo que ya muestra. |

### Con claude-subagent-statusline

[claude-subagent-statusline](https://github.com/GerardoFC8/claude-subagent-statusline) es una status line del mismo autor que muestra el proyecto, el modelo, el costo, el contexto, los límites de Claude y una fila por cada subagente en curso. Trae dos plugins: uno para la terminal (la status line de `settings.json`) y otro para la app de escritorio (`subagent-statusline-desktop`, que la dibuja sobre el cuadro de texto).

Con los dos instalados, Gemini se ve como un subagente más:

- **En la app**, agy-gemini pone su fila debajo de la barra de `subagent-statusline-desktop`, sin configurar nada.
- **En la terminal**, `/gemini-statusline on` envuelve esa status line y agrega la fila de Gemini debajo de lo que ya muestra.

### `/gemini-statusline on`

En la terminal, la status line es un comando de tu `settings.json`. `/gemini-statusline on` la envuelve con `scripts/statusline.mjs`, que ejecuta tu comando de siempre, imprime exactamente lo mismo y, solo mientras Gemini trabaja en esa sesión, agrega su fila debajo. Si no tenías status line, muestra solo la fila de Gemini cuando hay trabajo.

- Antes de cambiar nada guarda una copia en `settings.json.agy-gemini.bak`.
- Fija el refresco de la status line en 5 s para que se vea el avance.
- `/gemini-statusline off` deja tu status line exactamente como estaba.
- Se aplica a las sesiones que se abran después: una sesión ya abierta conserva la status line con la que empezó, y en ella la fila sigue saliendo sobre el cuadro de texto.
- La app de escritorio no usa la status line de `settings.json`, así que ahí esto no cambia nada.

## La herramienta `ask`

| Campo | Descripción |
| --- | --- |
| `prompt` | Obligatorio. El pedido completo para Gemini. |
| `model` | Slug de `agy models`. Por defecto `gemini-4-neon-medium`. Hay variantes `-low`, `-high` y `-xhigh`, y modelos `gemini-4-carbon-*` y `gemini-4-hydrogen-*` que gastan menos cuota. Los modelos Claude que lista agy se rechazan. |
| `mode` | `text` (por defecto) o `image`. |
| `cwd` | Carpeta de trabajo de agy. En `image` es obligatoria y tiene que ser una carpeta **nueva y vacía**. |
| `conversationId` | Para seguir una conversación anterior. |
| `timeoutMinutes` | De 1 a 10 (por defecto 10). |

En modo `image` el mod ejecuta agy con `--dangerously-skip-permissions --sandbox`, porque guardar la imagen requiere correr un comando y en modo no interactivo no hay a quién preguntarle. Por eso exige una carpeta vacía dedicada.

Cada pedido a agy gasta unos 10.000 tokens de base de tu cuota de Google, aunque la pregunta sea corta.

## Uso responsable

- Usa solo el CLI oficial `agy`, sin modificarlo. El mod nunca lee ni reutiliza los tokens de sesión de Antigravity.
- Pensado para pedidos puntuales, no para llamar a Gemini en bucle.
- El mod ejecuta `agy` con la búsqueda automática de actualizaciones apagada (`AGY_CLI_DISABLE_AUTO_UPDATE=true`), porque en Windows esa búsqueda abre por un instante una ventana de terminal. En su lugar, el mod corre `agy update` una vez al día, en segundo plano y sin ventana, cuando Gemini no está trabajando.

## Desarrollo

```
claude --plugin-dir <carpeta del repo>
claude plugin validate <carpeta del repo>
claude plugin test <carpeta del repo>
```

## Licencia

MIT
