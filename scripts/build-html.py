"""Regenerate the double-clickable app after editing urdflex.jsx."""
from pathlib import Path
root = Path(__file__).resolve().parent.parent
html = root / 'urdflex.html'
source = (root / 'urdflex.jsx').read_text().split('\n', 2)[2]
source = source.replace('export default function URDFEditor()', 'function URDFEditor()')
header = html.read_text().split('<script type="text/babel">')[0]
html.write_text(header + '<script type="text/babel">\nconst { useState, useEffect, useRef, useCallback, useMemo } = React;\n' + source + '\nReactDOM.render(React.createElement(URDFEditor), document.getElementById("root"));\n</script>\n</body>\n</html>\n')
