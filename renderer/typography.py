"""Use Inter for text and Noto's native bitmap strike for complete emoji."""
from functools import lru_cache
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
import emoji


@lru_cache(maxsize=80)
def font(size, weight):
    face = ImageFont.truetype(str(Path(__file__).with_name('Inter.ttf')), size)
    face.set_variation_by_axes([min(32, max(14, size-4)), weight])
    return face


@lru_cache(maxsize=1)
def emoji_font():
    return ImageFont.truetype(str(Path(__file__).with_name('NotoColorEmoji.ttf')), 109)


@lru_cache(maxsize=256)
def icon(value, size):
    tile = Image.new('RGBA', (136,128))
    ImageDraw.Draw(tile).text((0,64), value, font=emoji_font(), anchor='lm', embedded_color=True)
    return tile.resize((size,size), Image.Resampling.LANCZOS)


def runs(text):
    last = 0
    for item in emoji.emoji_list(text):
        start, end = item['match_start'], item['match_end']
        if start > last:
            yield text[last:start], False
        yield text[start:end], True
        last = end
    if last < len(text):
        yield text[last:], False


def measure(text, size, weight):
    face = font(size, weight)
    return sum(size if picture else face.getlength(part) for part,picture in runs(text))


def label(d,x,y,value,size,weight=450,color='#fcfcfc',width=1000,anchor='lm',*,shrink=True):
    text = str(value)
    length = measure(text,size,weight)
    if length > width:
        if shrink:
            size = max(round(.83*size),int(size*width/length))
            length = measure(text,size,weight)
        if length > width:
            units = [unit for part,picture in runs(text) for unit in ([part] if picture else part)]
            low, high = 0,len(units)
            while high-low > 1:
                mid = (low+high)//2
                if measure(''.join(units[:mid])+'…',size,weight) <= width:
                    low = mid
                else:
                    high = mid
            text = ''.join(units[:low]).rstrip()+'…'
            length = measure(text,size,weight)
    face = font(size,weight)
    if not emoji.emoji_list(text):
        d.text((x,y),text,font=face,anchor=anchor,fill=color)
        return
    x -= {'l':0,'m':.5,'r':1}[anchor[0]]*length
    for part,picture in runs(text):
        if picture:
            tile = icon(part,size)
            target = d._image
            xy = (round(x),round(y-size/2))
            if target.mode == 'RGBA':
                target.alpha_composite(tile,xy)
            else:
                target.paste(tile if target.mode=='RGB' else color,xy,tile)
            x += size
        else:
            d.text((x,y),part,font=face,anchor='lm',fill=color)
            x += face.getlength(part)
