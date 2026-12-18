"""Apply to a LOCAL copy of the backend only. Refuses to overwrite a different revision."""
from pathlib import Path
import sys, hashlib, json, shutil
here=Path(__file__).resolve().parent
if len(sys.argv)!=2:
    raise SystemExit('Usage: python apply_exact_base.py PATH_TO_LOCAL_SERVER')
target=Path(sys.argv[1]).resolve()
manifest=json.loads((here/'base_sha256.json').read_text())
for name,expected in manifest.items():
    p=target/name
    if not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest()!=expected:
        raise SystemExit('STOP: base differs for '+name+'; merge server-integration.patch manually with current source. No files written.')
for name in ['yandex-games.js','yandex-games.sql']:
    if (target/name).exists():
        raise SystemExit('STOP: '+name+' already exists; no files written.')
for name in manifest:
    shutil.copyfile(here/'replacements_if_exact_base'/name,target/name)
for name in ['yandex-games.js','yandex-games.sql']:
    shutil.copyfile(here/name,target/name)
print('Applied to local copy only. Check diff, run npm test, execute SQL and deploy manually.')
