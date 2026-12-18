<p align="right"><a href="./README.md">English</a> · <a href="./README_CN.md">中文</a></p>

<p align="center">
  <img src="docs/assets/team-intelligence.webp" alt="AGI Super Team: un equipo organizado de Agents y Skills para múltiples frameworks" width="900">
</p>

<p align="center"><img src="docs/assets/logo-intelligence.webp" width="64" height="64" alt="AGI Super Team logo"></p>

<h1 align="center">AGI Super Team</h1>

<p align="center"><strong>Un equipo organizado e instalable de Agents + Skills para frameworks de agentes de IA locales.</strong></p>

<p align="center">
  Empieza con un resultado: el CEO coordina a los ejecutivos, los ejecutivos delegan en especialistas, las Skills aportan métodos y un Governor independiente verifica el resultado.
</p>

AGI Super Team es un **sistema organizado y versionado de Agents + Skills**, no un plugin exclusivo de Codex. Un mismo contrato organizativo — **14 roles principales, 92 especialistas opcionales, 8 Teams orientados a resultados, Skills reutilizables y aprobación humana explícita** — se instala en **22 clientes locales de agentes de IA** (Claude Code, Codex, OpenClaw, Hermes, DeepSeek Harness y otros 17) mediante adaptadores explícitos. Cada adaptador traduce ese contrato a las capacidades reales del cliente de destino.

El repositorio posee las instrucciones versionadas, las reglas de selección y la instalación segura. Tu cliente de IA posee el modelo, las herramientas, las credenciales y la ejecución.

[**Explorar el sitio →**](https://aaaaqwq.github.io/AGI-Super-Team/)

## Qué hace tu equipo en una tarea concreta

Pide una página para tu producto y revisa el brief, los archivos y los hallazgos. Este flujo es ilustrativo; no es el registro de una ejecución completada.

![Ejemplo: CEO y CPO definen una página; PE y especialistas la crean; Governor revisa; tú decides el siguiente paso.](./docs/assets/team-workflow-es.svg)

| Tu objetivo | Entregables esperados | Team |
|---|---|---|
| Crear un producto | Brief → implementación → revisión | [product-delivery](./starter-kits/product-delivery/) |
| Crear contenido | Fuentes → borradores → revisión de afirmaciones | [content-creator](./starter-kits/content-creator/) |
| Investigar una decisión | Pregunta → evidencias → decisión | [research-decision](./starter-kits/research-decision/) |

## 🧠 El sistema en un minuto

| Capa | Lo que obtienes | Por qué importa |
|---|---|---|
| **🧩 Habilidades** | Archivos físicos canónicos `SKILL.md` agrupados en 14 categorías de resultados | Reutiliza manuales enfocados en lugar de reconstruir instrucciones para cada tarea |
| **🤖 Agents** | 14 paquetes de roles principales más 92 especialistas directos opcionales, con enrutamiento exacto y fuentes fijadas | Asigna responsables claros a planificación, ingeniería, producto, contenido, investigación y revisión |
| **🔁 Paquetes de equipo** | 8 Teams de resultados impulsados por manifiesto, desde Fundador Solitario hasta Equipo Completo | Empieza con el equipo más pequeño que pueda poseer el resultado en lugar de cargar todo |

<p>
  <a href="https://github.com/aAAaqwq/AGI-Super-Team/actions/workflows/validate-repository.yml"><img src="https://github.com/aAAaqwq/AGI-Super-Team/actions/workflows/validate-repository.yml/badge.svg" alt="Contratos del repositorio"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb" alt="Licencia MIT"></a>
  <img src="https://img.shields.io/badge/outcome%20fixture-validation%20pending-64748b" alt="Validación del fixture de resultados pendiente">
</p>

Team, C-suite, Subagents y Skills forman un grafo orientado a resultados, no una cadena de herencia de directorios. Un Team selecciona el C-suite mínimo suficiente; cada ejecutivo recibe Skills asignadas en una rama y una lista permitida de especialistas en otra; toda la evidencia pasa por una puerta independiente de Governor.

```mermaid
flowchart TD
  O["Resultado / Brief"] --> C["El coordinador delimita"]
  C --> T["Team Kit<br/>roles, entregables y controles"]
  T --> CEO["CEO coordinador"]
  CEO --> M["C-suite mínimo suficiente"]
  CEO --> G["Governor independiente"]
  M -->|"asignación de rol"| SK["Skills canónicas<br/>métodos reutilizables"]
  M -->|"delegación acotada"| L["Subagents directos<br/>especialistas de dominio"]
  L --> RI["Contrato del especialista<br/>trigger, entradas, salidas y límites"]
  SK --> W["Trabajo respaldado por evidencia"]
  RI --> W
  W --> G
  G --> CEO
  CEO --> H["Aprobación humana<br/>publicación, dinero, credenciales y acciones irreversibles"]
```

Skills y Subagents son ramas de capacidad paralelas bajo un rol C-suite, no una herencia automática `Subagent → Skill`. Consulta [Cómo se conectan Teams, Agents C-suite, Subagents y Skills](./docs/guides/team-agent-skill-architecture.md) para el compilador de contratos, la secuencia de runtime, el mapeo entre frameworks y sus invariantes.

## 🎯 Comienza con un resultado

Elige el equipo que corresponda al resultado. Cada Team incluye un CEO coordinador, un núcleo ejecutivo acotado, una puerta independiente de Governor y acceso a otros ejecutivos o especialistas cuando exista una brecha de evidencia concreta.

| Equipo | Entradas | Entregables de evaluación previstos | Núcleo |
|---|---|---|---|
| [🚀 Solo Founder](./starter-kits/solo-founder/) | Una idea de producto o brief de lanzamiento acotado | Decisión de producto, plan test-first, evidencia de lanzamiento y decisión de Governor | CEO, CPO, PE, Governor |
| [✍️ Content Creator](./starter-kits/content-creator/) | Fuentes aprobadas, audiencia y canal | Brief de evidencia, borradores listos para el canal, medición y revisión de afirmaciones | CEO, CRO, CCO, CMO, Governor |
| [📊 Quant Research](./starter-kits/quant-trader/) | Una hipótesis y datos históricos | Especificación reproducible de backtest, memo de riesgos y puerta independiente | CEO, CQO, CDO, CFO, Governor |
| [🧱 Product Delivery](./starter-kits/product-delivery/) | Un problema de usuario validado y restricciones de entrega | Brief de producto, decisión de arquitectura, cambio probado y handoff de release | CEO, CPO, CTO, PE, Governor |
| [🔬 Research Decision](./starter-kits/research-decision/) | Una pregunta de alto impacto y criterios de decisión | Plan de investigación, mapa de evidencia, síntesis citada y memo de decisión | CEO, CRO, CDO, Governor |
| [📣 Go To Market](./starter-kits/go-to-market/) | Posicionamiento validado y objetivo de lanzamiento o ingresos | Brief de posicionamiento, activos de lanzamiento, experimento de ingresos y control de riesgo | CEO, CPO, CMO, CCO, CSO, Governor |
| [🚨 Operations Response](./starter-kits/operations-response/) | Un incidente o fallo de entrega acotado | Alcance, contención, recuperación verificada y revisión posterior | CEO, COO, CTO, PE, Governor |
| [🏛️ Executive Team](./starter-kits/full-team/) | Un brief empresarial multifuncional | Plan de enrutamiento ejecutivo, artefactos especialistas, revisión independiente y handoff verificado | Los 14 roles principales disponibles; CEO coordina y Governor revisa |

Comienza con el equipo completo más pequeño que pueda asumir el resultado. `full-team` habilita los 14 roles principales, pero el CEO solo activa los roles y especialistas justificados por el brief.

## ✨ Explorar habilidades por procedencia

Elige primero el límite de confianza y luego busca por tema. Las etiquetas de procedencia describen evidencia de origen revisada; no afirman verificación en runtime.

| [Original del proyecto](./catalog/#project-original-skills) | [Adaptada](./catalog/#adapted-skills) | [Recopilada](./catalog/#collected-skills) | [Origen desconocido](./catalog/#unknown-origin-skills) |
|---|---|---|---|
| Trabajo propio con digest | Modificada desde una fuente nombrada | Preservada de una fuente nombrada | Pendiente de revisión de origen |

## 🧭 Explorar habilidades por resultado

El README raíz permanece curado. Usa el catálogo generado cuando necesites el inventario completo y buscable.

| Construir y operar | Alcanzar y crear | Decidir y automatizar |
|---|---|---|
| [🤖 Agentes de IA y Orquestación](./catalog/#ai-agents-orchestration) | [📈 Marketing, SEO y Crecimiento](./catalog/#marketing-seo-growth) | [📊 Datos, Analítica e Investigación](./catalog/#data-analytics-research) |
| [💻 Ingeniería de Software](./catalog/#software-engineering) | [✍️ Contenido, Medios y Publicación](./catalog/#content-media-publishing) | [🧭 Operaciones Empresariales y Estrategia](./catalog/#business-operations-strategy) |
| [☁️ Nube, DevOps y Confiabilidad](./catalog/#cloud-devops-reliability) | [🤝 Ventas, CRM y Éxito del Cliente](./catalog/#sales-crm-customer-success) | [⚙️ Apps y Automatización de Flujos](./catalog/#apps-workflow-automation) |
| [🛡️ Seguridad, Privacidad y Legal](./catalog/#security-privacy-legal) | [🎨 Producto, Diseño y UX](./catalog/#product-design-ux) | [💹 Finanzas, Trading y Mercados](./catalog/#finance-trading-markets) |
| [🧰 Dominios Especializados y Utilidades](./catalog/#general-utilities) | [🇨🇳 Flujos de Plataformas Chinas](./catalog/#chinese-platform-workflows) | |

Explora el repositorio por profundidad:

| Ruta | Ideal para |
|---|---|
| [Resumen de habilidades](./skills/) | Niveles de soporte, puntos de inicio acotados y orientación de descubrimiento |
| [Catálogo de habilidades generado](./catalog/) | Cada habilidad física canónica agrupada por resultado de tarea |
| [Agentes](./agents/) | Persona, identidad, flujo de trabajo y orientación de herramientas |
| [Guías prácticas](./docs/guides/) | Codex, Claude Code, compatibilidad, elección de equipo y límites de flujo de trabajo |
| [Recetarios](./cookbook/) | Materiales más largos para contenido, prompts, investigación y flujos cuantitativos |
| [Mapa de arquitectura](./ARCHITECTURE.md) | Fuentes de verdad, salidas generadas, puntos de entrada públicos y propiedad de cambios |
| [Modelo de conexión Team / Agent / Skill](./docs/guides/team-agent-skill-architecture.md) | Selección del Team, enrutamiento de gestores, asignación de Skills, compilación del Adapter y delegación en runtime |
| [Lenguaje compartido](./CONTEXT.md) | Módulo, Interfaz, Adaptador, evidencia y terminología de producto |

Para comparar fuentes externas revisadas antes de instalar una Skill, consulta [`agent-skill-repository-index`](./skills/agent-skill-repository-index/).

<a id="coding-agent-quick-start"></a>
## Inicio rápido para agentes de codificación

Pega este prompt en Claude Code, Codex, OpenClaw u otro agente de codificación. Autoriza la instalación solo después de una vista previa limpia.

```text
Instala AGI Super Team desde https://github.com/aAAaqwq/AGI-Super-Team en este entorno de agente de codificación.

1. Detecta el cliente actual y ejecuta `npx -y agi-super-team@latest --list-tools`.
2. Elige exactamente un adaptador que coincida. Nunca uses `--all-tools` para esta instalación.
3. Si este cliente admite subagentes nativos, incluye `--all-subagents`; si no, omítelo e indica la limitación.
4. Ejecuta primero el comando elegido sin `--install`. Muestra la versión resuelta, los destinos, los archivos gestionados y los conflictos.
5. Si el destino es inequívoco y la vista previa está limpia, ejecuta la misma selección con `--install --connect` y después un `--doctor` aparte.
6. Detente en lugar de sobrescribir archivos no gestionados, usar credenciales o adivinar si el framework o el destino no están claros.
7. Informa qué se instaló, si la delegación nativa está disponible y si debo reiniciar o abrir una tarea nueva.
```

## Inicia tu primer swarm

Tras la instalación, reinicia el cliente o abre una tarea nueva. Empieza con este prompt reutilizable:

```text
Swarm agents: <tu resultado>

Actúa como coordinador CEO.
- Define el resultado y los criterios de aceptación.
- Elige el equipo mínimo suficiente.
- Paraleliza solo trabajo independiente con propiedad explícita de archivos.
- Usa Skills como métodos y exige una revisión independiente de Governor.
- Sintetiza un único resultado verificado.

Si la delegación multiagente nativa no está disponible, ejecuta el mismo plan de roles en secuencia y dilo. No publiques, despliegues, gastes dinero, uses credenciales ni tomes acciones irreversibles sin mi aprobación.
```

`Swarm agents:` es la señal de enrutamiento, no una promesa de paralelismo ilimitado. La concurrencia, el anidamiento, las herramientas y el acceso a modelos los controla el framework instalado.

<a id="instalar-en-tu-framework-de-agentes"></a>
<a id="manual-cli-installation"></a>
## Instalación manual por CLI

La vista previa no escribe nada; `--install` es el único límite de escritura. Sustituye `claude-code` por un ID de `--list-tools`:

```bash
npx -y agi-super-team@latest --list-tools
npx -y agi-super-team@latest --tool claude-code                  # vista previa
npx -y agi-super-team@latest --tool claude-code --install --connect
npx -y agi-super-team@latest --tool claude-code --doctor         # verificar
```

El paquete npm incluye la biblioteca completa de Skills, mantiene accesibles sus puntos de entrada `SKILL.md` e incluye `catalog/skill-index.json`. Por defecto instala solo las Skills asignadas a los Agents seleccionados por `config/team-manifest.json`; usa `--skill <name>` para una Skill individual, `--all-skills` para toda la biblioteca y `--list-skills` para listar todos los nombres. La colección [Skills originales de Daniel](./skills/original/) reúne trabajo propio con procedencia revisada.

Usa `--all-tools` solo cuando quieras intencionadamente cada adaptador global y de proyecto. Para canalizaciones reproducibles, resuelve y fija una versión exacta:

```bash
AGI_VERSION="$(npm view agi-super-team version)"
npx -y "agi-super-team@${AGI_VERSION}" --tool claude-code --install --connect
```

`npm view agi-super-team version` muestra a qué resuelve `@latest`; `node -p "require('./package.json').version"` muestra este árbol de código. Las dist-tags distintas de `latest` no garantizan apuntar a una versión actual; consulta el [diagnóstico fechado de la versión 1.5.0](./docs/guides/npm-release-status.md) para un ejemplo de recuperación.

### Cinco frameworks principales

Cinco frameworks implementan el contrato completo de Adapter, incluida la generación nativa de Agents y un recibo de conexión:

| Plataforma | `--tool` | Capacidad instalada |
|---|---|---|
| Claude Code | `claude-code` | Agents Markdown nativos + Skills canónicas + orquestador de Claude |
| Codex | `codex` | CEO en la sesión principal + Agents TOML nativos + Skills canónicas |
| OpenClaw | `openclaw` | Workspaces de Agent con namespace + Skills canónicas + fusión segura de configuración |
| Hermes Agent | `hermes` | Skills de rol + Skills canónicas + blueprints de Profiles/Kanban |
| DeepSeek Harness | `dsh` | Parche cordis declarativo que habilita la raíz de Skills + bloque CEO en AGENTS.md + preset |

`--install` materializa los archivos; `--install --connect` también escribe un recibo de conexión. OpenClaw hace primero un dry-run y después actualiza las entradas gestionadas de `agents.list`, conservando los Agents no gestionados y sin crear bindings de canal. Claude y Codex usan descubrimiento por sistema de archivos. Hermes genera blueprints, pero no crea Profiles, tareas Cron ni un Gateway. Consulta la [guía de adaptadores principales](./docs/guides/harness-adapters.md) para rutas, permisos y requisitos de recibos.

Los 92 especialistas se organizan bajo 11 ejecutivos gestores y se instalan con las mismas opciones en cualquier `--tool`:

```bash
npx -y agi-super-team@latest --tool <id> --with-subagents cto
npx -y agi-super-team@latest --tool <id> --all-subagents --install
```

Los otros diecisiete objetivos, la matriz completa de 22 adaptadores (incluido el estado runtime pendiente de cada cliente), las tablas de enrutamiento de subagentes, los plugins del ecosistema, los destinos personalizados y el instalador heredado `install.sh` están en [Todos los 22 objetivos de adaptador e instalación avanzada](./docs/guides/adapter-matrix.md). Cursor y Antigravity son experimentales. Los adaptadores instalan archivos; no demuestran que el cliente los haya cargado o ejecutado.

<p align="center">
  <a href="#coding-agent-quick-start"><strong>Instalar el equipo</strong></a>&nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="./.codex/INDEX.md">Inspeccionar el paquete Codex</a>
</p>

## ✅ Lo que es útil hoy

Ya puedes explorar un catálogo de habilidades determinista, inspeccionar cada instrucción de Agente, previsualizar un equipo seleccionado por manifiesto y ensamblar espacios de trabajo de roles locales sin sobrescribir archivos existentes.

| Afirmación | Evidencia | Estado |
|---|---|---|
| Inventario, conteos y referencias del repositorio | `npm run validate -- --warnings-as-errors` | **Verificado en este checkout** |
| Vista previa del instalador genérico, preflight, no-clobber y preparación | `npm test` | **Verificado en este checkout** |
| El catálogo generado cubre el inventario canónico | `npm run check:skills` | **Verificado en este checkout** |
| La clasificación de resultado principal coincide con el conjunto revisado fijo | [Método Gold Set](./docs/skill-taxonomy-gold-set.md) + [informe generado](./catalog/skill-taxonomy-evaluation.json) | **Puerta del conjunto revisado superada en este checkout** |
| Carga del cliente para un adaptador sin recibo coincidente | Recibo del arnés coincidente con la revisión | **Validación pendiente** |
| Calidad de la tarea o resultado empresarial | Fixture público, línea base, rúbrica y artefactos | **Validación pendiente** |

## 🧾 Recibo de instalación reproducible

Crea un destino desechable, demuestra que la vista previa no escribió nada, aplica y verifica los tres espacios de trabajo Fundador Solitario esperados:

```bash
AGI_SOLO_DEST="$(mktemp -d "${TMPDIR:-/tmp}/agi-solo-founder.XXXXXX")"

./install.sh --source "$PWD" --destination "$AGI_SOLO_DEST" solo-founder
test -z "$(find "$AGI_SOLO_DEST" -mindepth 1 -print -quit)"

./install.sh --source "$PWD" --destination "$AGI_SOLO_DEST" --apply solo-founder
test -f "$AGI_SOLO_DEST/workspace-ceo/SOUL.md"
test -f "$AGI_SOLO_DEST/workspace-pe/SOUL.md"
test -f "$AGI_SOLO_DEST/workspace-cco/SOUL.md"

python3 -m venv .venv
. .venv/bin/activate
python -m pip install --requirement requirements-dev.txt
npm test
npm run validate -- --warnings-as-errors
npm run check:skills
npm run check:taxonomy-evaluation
npm run check:architecture
```

Este recibo demuestra la selección impulsada por manifiesto, la seguridad de la vista previa, la copia por etapas y la integridad del repositorio para el checkout y destino inspeccionados. No demuestra la carga del arnés, la calidad de la tarea o los resultados empresariales.

<details>
<summary><strong>👀 Ver el storyboard: vista previa → aplicar → verificar</strong></summary>

<p align="center">
  <img src="assets/demo-install.gif" alt="Storyboard de terminal que muestra una vista previa de solo lectura, aplicación explícita y verificaciones del repositorio" width="900">
</p>

La animación usa rutas sanitizadas y es ilustrativa, no evidencia de tiempo de ejecución. Lee la [transcripción del storyboard](./assets/demo-install.txt).

</details>

## 🗂️ Arquitectura del repositorio

```mermaid
flowchart LR
  subgraph R["Repositorio AGI Super Team: contenido versionado, no un runtime"]
    S["skills/<br/>manuales reutilizables"]
    A["agents/<br/>14 roles principales + 92 especialistas opcionales"]
    M["team-manifest.json<br/>8 kits + mapeos de Skills"]
    C["plugins/agi-super-team-codex/<br/>paquete Codex curado"]
  end

  S --> I["install.sh<br/>vista previa → preflight → copia por etapas"]
  A --> I
  M --> I
  I --> W["workspace-agent<br/>archivos locales inspeccionables"]
  W --> H["Arnés externo<br/>modelo + herramientas + ejecución"]
  C --> H
  H --> O["Artefactos de tarea<br/>evidencia conductual pendiente"]

  S --> G["Generador de catálogo"]
  M --> G
  G --> K["catalog/<br/>índice de descubrimiento generado"]

  S --> V["Validador + pruebas"]
  A --> V
  M --> V
  I --> V
  V --> E["Recibo del repositorio<br/>estructura + seguridad de instalación"]
```

Fuentes de verdad: [`config/team-manifest.json`](./config/team-manifest.json) posee Agents, kits y asignaciones de Skills; [`config/repository-architecture.json`](./config/repository-architecture.json) posee Módulos, propietarios de rutas, linaje generado y estado del Adaptador; [`scripts/repository_model.py`](./scripts/repository_model.py) es el modelo de inventario compartido por validación y generación. [`agents/`](./agents/) y [`skills/`](./skills/) son entradas autoradas; [`catalog/`](./catalog/) es salida generada y nunca una fuente de inventario; [`config/external-skill-sources.json`](./config/external-skill-sources.json) registra tumbas para enlaces locales de máquina eliminados, incluidos campos de procedencia sin resolver. El texto del README y los archivos de catálogo generados no son fuentes de inventario.

## 🧠 Topología del equipo

```text
Fundador / Operador
└── CEO: coordinación y puertas de calidad
    ├── CTO / PE: arquitectura e implementación
    ├── CPO / CCO / CMO: producto, contenido y crecimiento
    ├── CQO / CFO / CDO: investigación cuantitativa, finanzas y datos
    ├── CLO / CRO / CSO / COO: legal, investigación, ventas y operaciones
    └── Gobernador: revisión independiente y escala
```

Los nombres de mentores son un encuadre creativo. No implican afiliación, respaldo o imitación garantizada.

## 🔌 Elegir una distribución

Usa el [instalador npm](#manual-cli-installation) para un framework concreto, el [paquete Codex curado](./.codex/INDEX.md) para detalles específicos de Codex o el [materializador genérico heredado](./docs/guides/adapter-matrix.md) para archivos neutrales respecto al arnés. La [guía de Claude Code](./docs/guides/claude-code-install.html) y la [guía de compatibilidad](./docs/guides/harness-compatibility.html) aportan contexto adicional; el manifiesto actual y los recibos vinculados a commits gobiernan las afirmaciones de soporte.

La ruta genérica requiere Bash y Node.js; la verificación del repositorio también requiere npm y Python 3. La presencia del adaptador nunca establece paridad de características.

## 🛡️ Límites y aprobación humana

AGI Super Team no es un modelo, orquestador autónomo ni runtime de agente. Instalar archivos no hace que un arnés los cargue o ejecute automáticamente.

- La vista previa es la opción predeterminada y no escribe archivos; `--install` es el límite de escritura explícito. Reaplicar la misma selección es idempotente, los destinos gestionados diferentes se respaldan antes de reemplazarlos, se rechazan destinos con enlaces simbólicos o inseguros y `--no-agents` / `--no-skills` pueden reducir la carga. Los respaldos son ayudas de recuperación local, no una instantánea completa ni un sistema de desinstalación.
- Inspecciona comandos y dependencias de terceros antes de la ejecución.
- Nunca coloques credenciales, datos privados, sesiones del navegador o configuraciones de producción en una habilidad o problema.
- Mantén los flujos de trabajo financieros en entornos de investigación o simulación (paper-trading) hasta que sean validados independientemente.
- Exige aprobación humana explícita para publicaciones, mensajes, transacciones, implementaciones y operaciones destructivas.
- Reporta vulnerabilidades de forma privada a través de [GitHub Security Advisories](https://github.com/aAAaqwq/AGI-Super-Team/security/advisories/new).

El diseño del adaptador se inspiró en parte en [`jnMetaCode/agency-agents-zh`](https://github.com/jnMetaCode/agency-agents-zh) en el commit fijo [`2ecfabf8`](https://github.com/jnMetaCode/agency-agents-zh/commit/2ecfabf8e944ccdfed63ad8c44d5241290af6977).

## 🤝 Contribuir y obtener ayuda

- [Reportar un problema reproducible](https://github.com/aAAaqwq/AGI-Super-Team/issues/new/choose)
- [Contribución y procedencia](./CONTRIBUTING.md)
- [Configuración y recuperación](./setup.md)
- [Política de seguridad](./SECURITY.md)
- [Licencia MIT](./LICENSE)

Ocho conjuntos de datos de este repositorio — el catálogo de skills, los índices de agentes, los paquetes de harness y los informes de calidad y taxonomía, entre otros — se generan a partir de `skills/` y `config/` y se confirman junto a ellos. Activa el hook de pre-commit una vez por clon para que editar cualquiera de esos directorios los regenere en lugar de dejarlos desincronizados:

```bash
git config core.hooksPath .githooks
```

El hook ejecuta `npm run build:all` en los commits que tocan `skills/` o `config/`, prepara lo que reescribió y bloquea el commit cuando falla un generador o cuando el cambio supera un límite del trinquete de calidad. **No está activo por defecto** — `core.hooksPath` es estado de cada clon — así que ejecuta el comando anterior después de clonar. Consulta [CONTRIBUTING.md](./CONTRIBUTING.md) para las dos barreras y la alternativa manual.

## ⭐ Estrellas de GitHub

Sigue la tendencia pública de estrellas de AGI Super Team. La visualización en vivo es proporcionada por Star History; haz clic en el gráfico para consultar la línea de tiempo interactiva.

<p align="center">
  <a href="https://www.star-history.com/?type=date&amp;legend=top-left&amp;repos=aAAaqwq%2FAGI-Super-Team">
    <img src="https://api.star-history.com/svg?repos=aAAaqwq/AGI-Super-Team&amp;type=Date&amp;legend=top-left" alt="Gráfico de Historial de Estrellas de AGI Super Team">
  </a>
  <br>
  <sub>Gráfico en vivo por Star History · <a href="https://github.com/aAAaqwq/AGI-Super-Team/stargazers">Ver Estrellas en GitHub</a></sub>
</p>

Si AGI Super Team realmente te ha ahorrado tiempo, puedes [dar una estrella al repositorio](https://github.com/aAAaqwq/AGI-Super-Team) para encontrarlo de nuevo fácilmente.
