"""Bound resource extraction used by the OpenCode Go Results role."""
import json
import runpy
import sys
import zipfile
from pathlib import Path


def check_size(source, item):
    locator = item['locator']
    if locator['kind'] == 'pdf-page':
        import fitz
        with fitz.open(source) as pdf:
            page_number = locator['page']
            if not 1 <= page_number <= len(pdf):
                raise ValueError('page out of range')
            page = pdf[page_number - 1]
            clip = fitz.Rect(item['rect']) if 'rect' in item else page.rect
            if clip.is_empty or clip.is_infinite or not page.rect.contains(clip):
                raise ValueError('crop outside page')
            if clip.width * clip.height * 4 > 16_000_000:
                raise ValueError('crop too large; select a smaller region')
    else:
        with zipfile.ZipFile(source) as doc:
            if doc.getinfo(item['media']).file_size > 16 * 1024 * 1024:
                raise ValueError('media too large')


if __name__ == '__main__':
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        request = json.load(sys.stdin)
        check_size(request['source_path'], request['items'][0])
        helper_path = Path(__file__).resolve().parents[1] / 'lib' / 'reading-resource-tool.py'
        extract = runpy.run_path(str(helper_path))['extract']
        print(json.dumps(extract(request), ensure_ascii=False))
    except (KeyError, ValueError, OSError, zipfile.BadZipFile) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
