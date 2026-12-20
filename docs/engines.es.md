# Motores compatibles

Reversa funciona con los principales motores de IA del mercado. El instalador detecta automáticamente cuáles están presentes en el entorno, pero puedes agregar más en cualquier momento con `npx reversa add-engine`.

---

## Compatibilidad

| Motor | Archivo creado | Skills path | Cómo activar |
|-------|---------------|-------------|--------------|
| **Claude Code** ⭐ | `CLAUDE.md` | `.claude/skills/reversa-*/` y `.agents/skills/reversa-*/` | `/reversa` |
| **Codex** ⭐ | `AGENTS.md` | `.agents/skills/reversa-*/` | `reversa` |
| **Cursor** ⭐ | `.cursorrules` | `.agents/skills/reversa-*/` | `/reversa` |
| **Gemini CLI** | `GEMINI.md` | `.agents/skills/reversa-*/` | `/reversa` |
| **Windsurf** | `.windsurfrules` | `.agents/skills/reversa-*/` | `/reversa` |
| **Antigravity** | `AGENTS.md` | `.agents/skills/reversa-*/` | `/reversa` |
| **Kiro** | (ninguno) | `.kiro/skills/reversa-*/` y `.agents/skills/reversa-*/` | `/reversa` |
| **Opencode** | `AGENTS.md` | `.agents/skills/reversa-*/` | `reversa` |
| **Hermes** | `AGENTS.md` | `.agents/skills/reversa-*/` | `reversa` |
| **Cline** | `.clinerules` | `.agents/skills/reversa-*/` | `/reversa` |
| **Roo Code** | `.roorules` | `.agents/skills/reversa-*/` | `/reversa` |
| **GitHub Copilot** | `.github/copilot-instructions.md` | `.agents/skills/reversa-*/` | `/reversa` |
| **Aider** | `CONVENTIONS.md` | `.agents/skills/reversa-*/` | `reversa` |
| **Pi** | `AGENTS.md` (CLI) o ninguno (paquete de pi) | `.agents/skills/reversa-*/` (CLI) o el paquete de pi | `/reversa` (paquete de pi) o `reversa` |
| **Amazon Q Developer** | `.amazonq/rules/reversa.md` | `.agents/skills/reversa-*/` | `/reversa` |

---

## Claude Code

El motor más probado y con mejor soporte. Usa slash commands nativos, lo que hace la activación intuitiva. Reversa crea los archivos en `.claude/skills/` y en `.agents/skills/` (para compatibilidad con otros motores que puedan agregarse después).

---

## Codex

Totalmente compatible. Como Codex no usa slash commands, la activación es por el nombre del agente directamente: `reversa`, `reversa-scout`, etc. El archivo `AGENTS.md` en la raíz del proyecto sirve como punto de entrada.

---

## Cursor

Compatible vía `.cursorrules`. Cursor lee las reglas de ese archivo y los agentes quedan disponibles como skills.

---

## Gemini CLI y Windsurf

Soporte completo. Los agentes viven en `.agents/skills/` y se acceden mediante los mecanismos nativos de cada motor.

---

## Antigravity

Plataforma de desarrollo agéntico de Google, lanzada en noviembre de 2025. Lee `AGENTS.md` nativamente (mismo archivo de Codex). Si Codex ya está instalado en el proyecto, el `AGENTS.md` existente se reutiliza sin duplicación. Comando CLI: `agy`.

---

## Kiro

IDE agéntico de Amazon. Kiro descubre skills nativamente en `.kiro/skills/`, sin necesidad de steering documents. El instalador coloca los agentes en `.kiro/skills/` (y también en `.agents/skills/` para compatibilidad con otros motores). La activación es vía `/reversa` o auto-discovery por la descripción del skill.

---

## Opencode

Agente de codificación open source para terminal (SST). Lee `AGENTS.md` nativamente, misma convención de Codex. Comando CLI: `opencode`. Como Codex, la activación es por el nombre del agente: `reversa`.

---

## Hermes

Agente personal para terminal (Python). Lee `AGENTS.md` nativamente, el mismo archivo de Codex. Comando CLI: `hermes`. La activación es por el nombre del agente: `reversa`.

Hermes solo descubre skills en su propia casa (`~/.hermes/skills/`), nunca en el proyecto, así que llega a los agentes de Reversa por la ruta citada en `AGENTS.md` (`.agents/skills/reversa/SKILL.md`), no por descubrimiento automático. Para tenerlos como slash commands nativos (`/reversa`), agregue el `.agents/skills` del proyecto en `skills.external_dirs` del `config.yaml` de Hermes, con ruta **absoluta** (las entradas relativas se resuelven contra `HERMES_HOME`, no contra el proyecto). El instalador no toca ese archivo.

---

## Cline y Roo Code

Extensiones de VS Code con soporte a reglas personalizadas vía `.clinerules` y `.roorules` respectivamente. El patrón es idéntico a Cursor y Windsurf: archivo de reglas en la raíz del proyecto que instruye al agente al activar `/reversa`.

---

## GitHub Copilot

Usa `.github/copilot-instructions.md` como archivo de instrucciones personalizadas, leído automáticamente por Copilot en cada sesión. El instalador crea el archivo dentro de `.github/` (que puede ya existir en el proyecto).

---

## Aider

Agente de codificación para terminal. El entry file `CONVENTIONS.md` en la raíz se pasa vía `--read CONVENTIONS.md` o se configura en `.aider.conf.yml`. Como Codex y Opencode, la activación es por nombre: `reversa`.

---

## Pi

Agente de programación para la terminal ([pi.dev](https://pi.dev)). Dos caminos:

- **Paquete de pi (recomendado):** `pi install npm:pi-reversa`, luego `/reversa-install` y `/reversa` dentro del proyecto. El paquete sirve todos los agentes como skills de pi, cada uno con su slash command, convierte los comandos de `npx reversa` en comandos de pi (`/reversa-install`, `/reversa-status`, `/reversa-update`, `/reversa-add-engine`, `/reversa-uninstall`, `/reversa-export-diagrams`), bloquea antes de ejecutarse las escrituras que la política de edición del legado prohíbe y añade las herramientas `reversa_ask` (menú interactivo) y `reversa_subagent` (subagentes aislados) que las skills esperan. Detalles en [`pi/README.md`](https://github.com/quantmind-br/pi-reversa/blob/main/pi/README.md).
- **CLI:** elige **Pi** en `npx reversa install`. Las skills van a `.agents/skills/`, que pi lee de forma nativa, y el `AGENTS.md` lleva la regla. La activación es por nombre (`reversa`) o `/skill:reversa`, sin los comandos, las herramientas ni el bloqueo del paquete.

---

## Amazon Q Developer

CLI de IA de AWS. Usa reglas en `.amazonq/rules/` para instruir al agente por proyecto. El instalador crea `.amazonq/rules/reversa.md` sin interferir con otras reglas que puedas tener en esa carpeta.

---

## Múltiples motores en el mismo proyecto

Puedes tener todos los motores instalados al mismo tiempo. Los agentes en `.agents/skills/` son compartidos por todos. El instalador crea los archivos de entrada específicos de cada motor sin conflicto entre ellos.

Si trabajas en equipo y cada persona usa un motor diferente, funciona con normalidad: cada uno usa el archivo de entrada de su motor, pero todos los agentes están en el mismo lugar.
