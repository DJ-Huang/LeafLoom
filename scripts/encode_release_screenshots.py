"""Encode actual renderer screenshots without modifying their content or metadata."""
from hashlib import sha256
import io
import json
from pathlib import Path
from PIL import Image
from PIL import ImageChops
ROOT = Path(__file__).resolve().parents[1]
LOCALES = ('en','zh-CN','ja')
SHOTS = ('01-welcome','04-search', 'showcase-ai', 'showcase-attachments', 'showcase-chatgpt-settings',
         'showcase-downloads', 'showcase-graph', 'showcase-html', 'showcase-markdown', 'showcase-originals',
         'showcase-studio', 'showcase-workhub')
if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser()
    parser.add_argument('captures',type=Path)
    options=parser.parse_args()
    result={}
    for shot in SHOTS:
        hashes=set()
        for lang in LOCALES:
            original=options.captures/lang/(shot+'.png')
            target=ROOT/'assets/screenshots'/lang/(shot+'.webp')
            with Image.open(original) as source:
                assert source.format=='PNG'
                rgb=source.convert('RGB')
                assert rgb.width>=600 and rgb.height>=325
                if shot not in ('showcase-studio','showcase-workhub','showcase-chatgpt-settings'):
                    assert rgb.size==(1800,1125), (shot,rgb.size)
                out=io.BytesIO()
                rgb.save(out,'WEBP',lossless=True,method=6)
                # Preserve text exactly when practical. Bound image-heavy grids.
                if out.tell()>140_000:
                    out=io.BytesIO()
                    rgb.save(out,'WEBP',quality=89,method=6)
                encoded=out.getvalue()
            assert len(encoded)<=160_000, (shot,len(encoded))
            with Image.open(io.BytesIO(encoded)) as check:
                assert check.format=='WEBP' and check.size==rgb.size
                check.load()
                if len(encoded) and encoded[12:16]==b'VP8L':
                    assert ImageChops.difference(rgb,check.convert('RGB')).getbbox() is None
            target.write_bytes(encoded)
            digest=sha256(encoded).hexdigest()
            assert digest not in hashes, (lang,shot,'Shared language asset')
            hashes.add(digest)
            result[f'{lang}/{shot}']={'bytes':len(encoded),'source_bytes':original.stat().st_size,'size':rgb.size,'sha256':digest}
    print(json.dumps(result,ensure_ascii=False,indent=2))
