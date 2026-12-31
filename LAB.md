# Lab: qué se probó y cómo quitarlo

Copia experimental de Terminal Manager. Tiene su propio nombre, icono de versión `DEV` y carpeta de datos
(`~/.local/share/local.terminal-manager.dev`), así que convive con la app instalada sin tocarla.

| Idea | Cómo probarla | Cómo apagarla | Commit |
|---|---|---|---|
| Arrastre nuevo de pestañas y secciones | Arrastra una fila; la lista se abre donde va a caer. Esc cancela. Sobre un panel, la acopla | — | `drag tabs and sections` |
| Claude espera (amarillo) o terminó (verde) | Aparece en la pestaña, en la sección cerrada y en la barra de abajo; clic en la barra lleva a la pestaña | — | `tell a waiting Claude` |
| Aviso de escritorio | Comando de más de 10 s, o Claude, con otra ventana delante; clic en el aviso abre la pestaña | Notify when in another window | `desktop notification` |
| Pestaña nueva en la carpeta actual | `Ctrl+T` | New tabs open in the current folder | `open new tabs` |
| Reabrir pestaña cerrada | `Ctrl+Shift+T` o el botón Reopen; vuelve con su carpeta y su sesión de Claude | — | `reopen closed tabs` |
| Teclas | `Ctrl+1…9` pestaña, `Ctrl +/−/0` letra, `Ctrl+Shift+flechas` panel, doble clic en el divisor iguala | — | `keys for panes` |
| Atenuar paneles sin foco, contraste mínimo | Divide la vista | Dim panes / Minimum text contrast | `dim panes` |
| Cinco temas más, seguir el modo del sistema | Ajustes, Appearance | Follow the light or dark mode | `five more themes` |
| Saltar entre comandos | `Ctrl+Shift+RePág / AvPág` | — | `jump between commands` |
| Copiar la salida de un comando | `Ctrl+Shift+O`: el comando al que saltaste, o el último | — | `jump between commands` |
| Clic mueve el cursor en la línea que escribes | Clic en medio de un comando sin enviar | Click moves the cursor | `jump between commands` |
| Soltar archivos escribe su ruta | Arrastra un archivo al panel | — | `jump between commands` |
| Barra de progreso | Programas que la informan (OSC 9;4): `printf '\e]9;4;1;40\a'; sleep 3` | — | `jump between commands` |
| Ajustes por páginas, con galería de temas y lista de atajos | `Ctrl+,` | — | `new settings` |
| Tema negro Warp Dark | Ajustes, Appearance | Elige otro | `new settings` |
| Paleta y menú de pestaña con iconos y teclas | `Ctrl+K`; `⋮` de una pestaña | — | `new settings` |
| Estrella de Claude animada; se detiene cuando Claude termina, aunque deje un proceso corriendo | A la vista | — | `new settings` |
| `Ctrl+Z` deshace en Claude en vez de suspenderlo | Dentro de Claude | — | `new settings` |
| Panel de cambios de git | `Ctrl+Shift+G`, o clic en `±` abajo. El clip escribe la ruta en la terminal; un número de línea abre VS Code | — | `changes panel` |
| Chips en el prompt de bash: Python, Node, carpeta, rama y cambios | Clic en un chip: cambiar de versión, carpeta o rama, crear rama o `.venv`. Escribe para buscar | Ajustes, Terminal, Chips with menus | `chips in the prompt` |
| Entorno de Python automático | Entra a una carpeta con `.venv`, `venv` o `env`; se apaga al salir. Si haces `deactivate`, no vuelve hasta que salgas y entres | Start the Python environment of the folder | `chips in the prompt` |
| Botones de los avisos del mismo ancho; renombrar selecciona todo | Borrar una sección; doble clic en una pestaña o sección | — | `chips in the prompt` |
| No se ofrece una sesión de Claude que ya es de otra pestaña | Dos pestañas en la misma carpeta | — | `chips in the prompt` |
| Carpeta y rama bajo cada pestaña | A la vista | Folder and git branch under each tab | `visual redesign` |
| Números de pestaña | Mantén `Ctrl` un momento | — | `visual redesign` |
| Vista previa de temas | `Ctrl+K`, escribe `theme` y muévete con las flechas | — | `visual redesign` |
| Paneles como tarjetas, tamaño al redimensionar, letra de interfaz, barra de estado, menús | A la vista | — | `visual redesign` |

La columna Commit da el inicio del título en `git log`. Los tres commits con más de una fila juntan varias ideas porque tocan las
mismas líneas: para sacar una de ellas se edita el código, no basta con revertir.
