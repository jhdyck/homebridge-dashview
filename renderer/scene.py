"""HomeView artwork shared by snapshots, previews and the live camera."""
import math
import base64
import io
from typing import NamedTuple
from random import Random
from functools import lru_cache
from pathlib import Path
from PIL import Image, ImageColor, ImageChops, ImageDraw, ImageFont, ImageFilter

INK = '#101010'
WHITE = '#fcfcfc'
SECONDARY = '#bcbcbc'
EMPIRE = '#b42c2c'
INSET, GAP, CORNER = 42, 42, 152
BOTTOM = 832
TEXT, DETAIL = '#191919','#49494c'
GLASS_RADIUS = 42
PANEL = '#252525'
RESAMPLE = Image.Resampling.LANCZOS


from typography import font, label, measure
import emoji

FINISHES = {
    'silver': (('#c1c3c5','#66696c','#f6f6f6'),('#292b30','#0d0e11','#52565e')),
    'starlight': (('#d1c6b3','#807568','#fff8e7'),('#3d352a','#16110d','#6c6050')),
    'rosePink': (('#e0b8b7','#915f68','#ffeceb'),('#482d35','#1f0d13','#865563')),
    'spaceGrey': (('#878a91','#35363c','#c3c7ce'),('#1b1d22','#07080a','#40444d')),
}
finish = 'silver'


def gradient(size,top,bottom):
    ramp = Image.linear_gradient('L').resize(size)
    return Image.composite(Image.new('RGB',size,bottom),Image.new('RGB',size,top),ramp)


def mix(first,last,amount):
    channels = zip(ImageColor.getrgb(first),ImageColor.getrgb(last))
    return '#%02x%02x%02x' % tuple(round(a+(b-a)*amount) for a,b in channels)


class Palette(NamedTuple):
    night: float
    text: str
    detail: str
    accent: str
    dial: str
    hand: str
    track: str


def palette(night=0):
    dark = night>=.5
    text = '#f5f5f7' if dark else TEXT
    detail = '#c2c4cb' if dark else DETAIL
    return Palette(night,text,detail,EMPIRE,mix('#fafafa','#18191c',night),
                   '#f6f6f7' if dark else '#111111',mix('#a2a3a5','#55575d',night))


DAY = palette()


@lru_cache(maxsize=2)
def backdrop(dark=False):
    # Fixed, isotropic grain keeps the matte finish stable between frames.
    size = (1088,1088)
    top,bottom,shine = FINISHES[finish][int(dark)]
    base = gradient(size,top,bottom)
    light = Image.radial_gradient('L').resize((2200,2100)).crop((740,770,1828,1858))
    base.paste(shine,(0,0,*size),light.point(lambda c:max(0,round(100-c*.67))))
    rng = Random(15)
    for w,h,k in [(624,624,.069),(1088,1088,.041)]:
        if dark: k *= .45
        grain = Image.frombytes('L',(w,h),rng.randbytes(w*h)).resize(size)
        noise = grain.point(lambda v:128+round((v-128)*k))
        base = ImageChops.add(base,noise.convert('RGB'),offset=-128)
    return base


@lru_cache(maxsize=20)
def rounded_mask(w,h,r):
    scale = 6
    width,height = w*scale,h*scale
    mask = Image.new('L',(width,height))
    pen = ImageDraw.Draw(mask)
    pen.rounded_rectangle((0,0,width-1,height-1),r*scale,255)
    return mask.resize((w,h),Image.Resampling.BOX)


def glass(image,box,theme=DAY):
    t = theme.night
    x,y,w,h = box
    mask = rounded_mask(w,h,GLASS_RADIUS)
    crop = image.crop((x,y,x+w,y+h))
    blur = crop.filter(ImageFilter.GaussianBlur(3.5))
    tint = gradient((w,h),mix('#ffffff','#41434a',t),mix('#eceef1','#26282f',t))
    material = Image.blend(blur,tint,.53)
    # A little extra light catches the glass near the curved edges.
    light = Image.radial_gradient('L').resize((w*3,h*3)).crop((w,h,w*2,h*2))
    material.paste('#ffffff',(0,0,w,h),light.point(lambda v:min(50,round(v*(.4-.34*t)))))
    # Restrained reflections along the inside rim and a soft contact shadow.
    halo = Image.new('L',(w+40,h+40))
    halo.paste(mask,(20,25))
    image.paste('#12151a',(x-20,y-20,x+w+20,y+h+20),
                halo.filter(ImageFilter.GaussianBlur(8)).point(lambda c:round(c*.17)))
    # Insetting both the bounds and radii keeps the highlights concentric.
    rim = 2
    inner = rounded_mask(w-2*rim,h-2*rim,GLASS_RADIUS-rim)
    pane = gradient((w,h),mix('#ffffff','#686a71',t),mix('#e1e3e5','#3e4047',t))
    pane.paste(material.crop((rim,rim,w-rim,h-rim)),(rim,rim),inner)
    image.paste(pane,(x,y),mask)


CARD_PAD = 24
LIST_PAD = 36
SHORT_HEIGHT = 176
LIST_HEIGHT = 836-120-GAP-SHORT_HEIGHT
SIDE_PAD = 68
COLUMN_WIDTH = (1088-2*SIDE_PAD-GAP)//2
RIGHT = SIDE_PAD+COLUMN_WIDTH+GAP
TODAY = (
    # Keep the saved time source for the weekday and date.
    (376,878,336,96),
    (SIDE_PAD,120,COLUMN_WIDTH,SHORT_HEIGHT),
    (SIDE_PAD,120+SHORT_HEIGHT+GAP,COLUMN_WIDTH,LIST_HEIGHT),
    (RIGHT,120,COLUMN_WIDTH,LIST_HEIGHT),
    (RIGHT,120+LIST_HEIGHT+GAP,COLUMN_WIDTH,SHORT_HEIGHT),
)


def condition(code,day):
    if code==0: return 'Sunny' if day else 'Clear'
    if code==1: return 'Mostly Sunny' if day else 'Mostly Clear'
    if code==2: return 'Partly Cloudy'
    if code==3: return 'Overcast'
    if code<50: return 'Fog'
    if code<60: return 'Drizzle'
    if code in (66,67): return 'Freezing Rain'
    if code<70: return 'Rain'
    if code<80 or code in (85,86): return 'Snow'
    if code<90: return 'Showers'
    return 'Thunderstorms'


def temp(t,widget):
    return str(round(t if widget.unit=='C' else t*1.8+32))+'°'


def symbol(image,x,y,code,day,size,max_height=None,right=False):
    """Layer a softly shaded cloud and weather details on a transparent tile."""
    tile = Image.new('RGBA',(400,360))
    d = ImageDraw.Draw(tile)
    if code<=2:
        cx,cy,r = (200,180,98) if code==0 else (130,124,70)
        if day:
            for i in range(8):
                a = i*math.tau/8
                points = [(cx+math.cos(a)*v,cy+math.sin(a)*v) for v in (r*1.25,r*1.54)]
                d.line(points,'#e8910b',16)
                for px,py in points:
                    d.ellipse((px-8,py-8,px+8,py+8),'#e8910b')
            sun = gradient((2*r,2*r),'#ffd650','#f59300')
            disk = Image.new('L',sun.size)
            ImageDraw.Draw(disk).ellipse((0,0,2*r-1,2*r-1),255)
            tile.paste(sun,(cx-r,cy-r),disk)
        else:
            d.ellipse((cx-r,cy-r,cx+r,cy+r),'#6881ae')
            d.ellipse((cx-r*.28,cy-r*1.36,cx+r*1.34,cy+r*.24),(0,0,0,0))
    if code:
        cy = 220 if code<3 else 194 if code==3 else 157
        cx = 228 if code<=2 else 200
        cloud = Image.new('L',tile.size)
        pen = ImageDraw.Draw(cloud)
        for dx,dy,r in [(-83,0,62),(-8,-33,95),(79,-4,66)]:
            pen.ellipse((cx+dx-r,cy+dy-r,cx+dx+r,cy+dy+r),255)
        pen.rectangle((cx-83,cy,cx+79,cy+62),255)
        tile.paste(gradient((400,190),'#ffffff','#92aac1'),(0,cy-128),
                   cloud.crop((0,cy-128,400,cy+62)))
        if 3<code<50:
            for yy in (252,287):
                d.rounded_rectangle((95,yy,304,yy+15),8,'#647d99')
        elif code>=95:
            d.polygon([(192,181),(155,264),(196,264),(175,334),(243,230),(203,230),(228,181)],'#ffb312')
        elif code>=50:
            for xx in (126,200,274):
                if condition(code,day)=='Snow':
                    d.ellipse((xx-14,253,xx+14,281),WHITE)
                else:
                    d.line((xx+10,250,xx-8,298),'#237fc5',16)
    if max_height:
        # Use the visible bounds, including precipitation and sun rays.
        tile = tile.crop(tile.getbbox())
        tile.thumbnail((size,max_height),RESAMPLE)
    else:
        tile = tile.resize((size,round(size*.9)),RESAMPLE)
    image.paste(tile,(x-(tile.width if right else tile.width//2),y-tile.height//2),tile)


@lru_cache(maxsize=1)
def ring():
    tile = Image.new('RGBA',(112,112))
    ImageDraw.Draw(tile).ellipse((1,1,110,110),outline='#939393',width=10)
    return tile.resize((28,28),RESAMPLE)


def list_capacity(box,agenda):
    _,_,w,h = box
    full = w>900 and h>650
    if box==TODAY[2] and agenda:
        return 5
    if box==TODAY[3] and not agenda:
        return 7
    step = (104 if agenda else 72) if full else (84 if agenda else 60)
    return max(1,(h-(120 if full else 96))//step)


def grocery_rows(rows,width,step,full,theme=DAY):
    # Place each divider just before its row so the repeated crop and
    # opening crop are identical, even at the seam.
    strip = Image.new('L',(width,len(rows)*step))
    d = ImageDraw.Draw(strip)
    for i,title in enumerate(rows):
        y = i*step
        if i:
            d.line((42,y-1,width-1,y-1),50)
        cy = y+step//2
        strip.paste(147,(0,cy-13,26,cy+13),ring().getchannel('A').resize((26,26),RESAMPLE))
        if not emoji.emoji_list(title):
            label(d,42,cy,title,36 if full else 28,450,250,width-42)
    ink = Image.new('RGBA',strip.size,theme.text)
    ink.putalpha(strip)
    for i,title in enumerate(rows):
        if emoji.emoji_list(title):
            label(ImageDraw.Draw(ink),42,i*step+step//2,title,28,450,theme.text,width-42)
    return ink


def paste_rows(image,rect,strip,offset=0):
    x,y,w,h = rect
    left,top = (round(offset),0) if strip.width>w else (0,int(offset))
    visible = strip.crop((left,top,left+w,top+h))
    if strip.width>w:
        # Match the trailing fade of the marquee in the live canvas.
        fade = Image.new('L',(w,h),255)
        pen = ImageDraw.Draw(fade)
        for i in range(min(14,w)):
            pen.line((w-1-i,0,w-1-i,h-1),round(255*i/14))
        visible.putalpha(ImageChops.multiply(visible.getchannel('A'),fade))
    elif strip.height>h:
        if offset>top:
            following = strip.crop((0,top+1,w,top+h+1))
            visible = Image.blend(visible,following,offset-top)
        fade = Image.new('L',(w,h),255)
        pen = ImageDraw.Draw(fade)
        for i in range(min(14,h)):
            for line in (i,h-i-1):
                pen.line((0,line,w-1,line),round(255*i/14))
        visible.putalpha(ImageChops.multiply(visible.getchannel('A'),fade))
    image.paste(visible,(x,y),visible)


def list_card(image,box,widget,data,status,scrolls,theme=DAY,*,paint_glass=True):
    x,y,w,h = box
    if paint_glass:
        glass(image,box,theme=theme)
    d = ImageDraw.Draw(image)
    agenda = widget.kind=='agenda'
    rows = data['rows'] if data else []
    full = w>900 and h>650
    today = box in TODAY[2:4]
    margin = LIST_PAD if today else 48 if full else 34
    left,right = x+margin,x+w-margin
    note = 'Delayed' if status=='Delayed' else ''
    heading_y = y+(margin+15 if today else 64 if full else 53)
    heading = 36 if today else 52 if full else 40
    label(d,left,heading_y,widget.name,heading,650,theme.accent,right-left-(105 if note else 0))
    if note:
        label(d,right,heading_y,note,23,500,theme.detail,96,'rm')
    if not rows:
        msg = status if data is None else 'No upcoming events' if agenda else 'All caught up'
        if today:
            label(d,x+w//2,y+h//2+18,msg,28,480,theme.detail,right-left,'mm')
        else:
            label(d,left,heading_y+64,msg,30,460,theme.detail,right-left)
        return
    start = 110 if full else 80
    capacity = list_capacity(box,agenda)
    count = min(len(rows),capacity)
    if not agenda:
        # Even bounds avoid rounding in the encoder's 4:2:0 planes.
        left,right = (left+1)//2*2,right//2*2
        step = 72 if full else 60
        if today:
            start = margin+44
            step = 56
        height = count*step
        overflow = len(rows)>count
        # Append a full viewport so a single moving crop crosses the seam.
        # Height minus viewport height is exactly one trip through the list.
        looping = overflow and scrolls is not None
        content = rows+rows[:count] if looping else rows[:count]
        strip = grocery_rows(content,right-left,step,full,theme=theme)
        if today and looping:
            # Exclude the next divider from both ends of the loop without
            # changing the scroll distance or the opening still.
            height -= 2
            strip = strip.crop((0,0,strip.width,strip.height-2))
        top = (y+start)//2*2
        rect = left,top,right-left,height
        if looping:
            scrolls.append((rect,strip))
        else:
            paste_rows(image,rect,strip)
        return
    if today:
        bar,title_size,time_size,title_offset = 26,29,23,15
        first = margin+54+bar
        last = h-margin-bar-1
        step = (last-first)/(capacity-1)
    else:
        bar,title_size,time_size,title_offset = (40,41,32,21) if full else (29,31,24,16)
        step = min((h-start-10)//count,130 if full else 112)
        first = start+step//2
    for i,row in enumerate(rows[:count]):
        cy = y+first+round(i*step)
        when,title,source,active = row
        d.rounded_rectangle((left,cy-bar,left+(6 if today else 7),cy+bar),4,theme.accent)
        title_y = cy-title_offset
        if active:
            d.rounded_rectangle((right-84,title_y-17,right,title_y+17),17,theme.accent)
            label(d,right-42,title_y,'Now',22,650,WHITE,76,'mm')
        label(d,left+25,title_y,title,title_size,570,theme.text,
              width=right-left-25-(98 if active else 0),shrink=False)
        label(d,left+25,cy+(24 if full else 17),when+('  ·  Work' if source=='work' else ''),
              time_size,490,theme.detail,right-left-25)


@lru_cache(maxsize=2)
def today_material(theme):
    # No titles, artwork or readings here. Reuse the expensive lighting
    # and glass passes on track changes, thumbnail requests and syncs.
    image = backdrop(bool(theme.night)).copy()
    for box in TODAY[1:]:
        glass(image,box,theme)
    return image


def render(readings,scrolls=None,theme=DAY,*,seconds_bar=True,swipe_indicators=True):
    cached = theme.night in (0,1)
    image = today_material(theme).copy() if cached else Image.blend(backdrop(False),backdrop(True),theme.night)
    footer(image,readings[0][1],theme,seconds_bar,swipe_indicators)
    today_weather(image,*readings[1],theme,paint_glass=not cached)
    for i in (2,3):
        list_card(image,TODAY[i],*readings[i],scrolls,theme,paint_glass=not cached)
    now_playing(image,TODAY[4],*readings[4],theme,scrolls,paint_glass=not cached)
    return image


@lru_cache(maxsize=2)
def note(size):
    side = size*4
    tile = gradient((side,side),'#51535b','#28292f')
    d = ImageDraw.Draw(tile)
    def coords(*values):
        return tuple(round(side*v/100) for v in values)
    d.polygon(coords(40,31,74,24,74,34,40,41),'#e0e1e5')
    for x,y in ((40,69),(70,62)):
        d.rectangle(coords(x,y-36,x+4,y),'#e0e1e5')
        d.ellipse(coords(x-14,y-7,x+4,y+7),'#e0e1e5')
    return tile.resize((size,size),RESAMPLE)


def progress_rect(box):
    x,y,w,h = box
    if box==TODAY[4]:
        # Keep moving overlays even-aligned for 4:2:0 video.
        start = (x+h+1)//2*2
        return start,y+h-CARD_PAD-6,x+w-CARD_PAD-start,5
    inset = 24
    return x+inset,y+h-22,w-2*inset,5


def music_line(image,scrolls,x,cy,width,text,size,weight,color):
    face = font(size,weight)
    length = math.ceil(measure(text,size,weight))
    if length<=width:
        label(ImageDraw.Draw(image),x,cy,text,size,weight,color,width)
        return
    # The final crop repeats the opening frame exactly. Only the ink
    # moves, leaving the glass and the other lines completely still.
    height = size+10
    distance = length+42
    strip = Image.new('RGBA',(distance+width,height),color)
    if emoji.emoji_list(text):
        strip = Image.new('RGBA',strip.size)
        label(ImageDraw.Draw(strip),0,height//2,text,size,weight,color,length)
        strip.paste(strip.crop((0,0,width,height)),(distance,0))
    else:
        alpha = Image.new('L',strip.size)
        ImageDraw.Draw(alpha).text((0,height//2),text,font=face,fill=255,anchor='lm')
        alpha.paste(alpha.crop((0,0,width,height)),(distance,0))
        strip.putalpha(alpha)
    rect = (x,cy-height//2,width,height)
    if scrolls is None:
        paste_rows(image,rect,strip)
    else:
        scrolls.append((rect,strip))


def now_playing(image,box,widget,data=None,status='Current',theme=DAY,scrolls=None,*,paint_glass=True):
    data = data or {}
    x,y,w,h = box
    if paint_glass:
        glass(image,box,theme)
    track,top,length,thickness = progress_rect(box)
    d = ImageDraw.Draw(image)
    timed = bool(data.get('duration'))
    if timed or box!=TODAY[4]:
        d.rounded_rectangle((track,top,track+length-1,top+thickness-1),2,theme.track)
    if box==TODAY[4]:
        size,cy,left = h-2*CARD_PAD,y+h//2,x+CARD_PAD
        tx,width = track,length
    else:
        size = min(152,h-64,w//3)//2*2
        cy,left = (y+h//2-10)//2*2,track
        tx = left+size+18
        width = track+length-tx
    if data.get('art'):
        with Image.open(io.BytesIO(base64.b64decode(data['art']))) as art:
            cover = art.convert('RGB').resize((size,size),RESAMPLE)
    else:
        cover = note(size)
    image.paste(cover,(left,cy-size//2),rounded_mask(size,size,GLASS_RADIUS-CARD_PAD if box==TODAY[4] else min(16,size//6)))
    if data.get('running') is False:
        badge = Image.new('RGBA',(128,128))
        pen = ImageDraw.Draw(badge)
        pen.ellipse((0,0,127,127),(18,18,20,205))
        for offset in (40,72):
            pen.rounded_rectangle((offset,36,offset+16,92),4,WHITE)
        badge = badge.resize((32,32),RESAMPLE)
        image.paste(badge,(left+size-40,cy+size//2-40),badge)
    if box==TODAY[4] and timed:
        cy -= 10
    if not data:
        label(d,tx,cy-18,'Now Playing',30,650,theme.text,width)
        label(d,tx,cy+20,status,26,500,theme.detail,width)
        return
    lines = [v for v in (data['title'],data.get('artist')) if v]
    step = 38 if box==TODAY[4] else min(44,(h-66)//2)//2*2
    for i,line in enumerate(lines):
        center = cy+step*i-step*(len(lines)-1)//2
        music_line(image,scrolls,tx,center,width,line,26 if i else 30,500 if i else 650,
                   theme.detail if i else theme.text)


def temperature_position(low,high,current):
    return .5 if high<=low else min(1,max(0,(current-low)/(high-low)))


# Keep the whole track below the native labels, including their drift,
# and above the swipe indicator. The video overlay needs even coordinates.
SECONDS_BAR = (104,1016,880,5)


def seconds_mask(timestamp):
    return bar_mask(SECONDS_BAR,timestamp%60/60)


def bar_mask(rect,fraction):
    _,_,width,height = rect
    mask = Image.new('L',(width,height+1))  # even height for YUV 4:2:0
    # The bar moves only 0.49 px per video frame. Blend the tip at
    # fractional positions so consecutive frames aren't identical.
    exact = width*min(1,max(0,fraction))
    length = int(exact)
    def draw(target,n):
        if n:
            ImageDraw.Draw(target).rounded_rectangle((0,0,n-1,height-1),height//2,255)
    draw(mask,length)
    other = Image.new('L',mask.size)
    draw(other,min(width,length+1))
    return Image.blend(mask,other,exact-length)


def footer(image,date,theme,seconds_bar,swipe_indicators):
    if swipe_indicators:
        for x,y,w,h,color in ((432,1064,224,8,WHITE),(792,16,88,8,theme.text)):
            mask = rounded_mask(w,h,h//2).point(lambda v:round(v*.48))
            image.paste(color,(x,y,x+w,y+h),mask)
    if seconds_bar:
        x,y,w,h = SECONDS_BAR
        ImageDraw.Draw(image).rounded_rectangle((x,y,x+w-1,y+h-1),h//2,theme.track)

    if not date:
        return
    # HomeView owns the camera label and digital time. Match .face span
    # in the preview without tying artwork to either moving overlay.
    x,y,w,h = TODAY[0]
    ink = Image.new('L',(w,h+16))
    pen = ImageDraw.Draw(ink)
    for i,value in enumerate(date[:2]):
        label(pen,w//2,8+h//4+i*h//2,value,36,590,255,w,'mm')
    shadow = ink.filter(ImageFilter.GaussianBlur(3)).point(lambda v:round(v*.44))
    image.paste(INK,(x,y-6,x+w,y+h+10),shadow)
    image.paste(WHITE,(x,y-8,x+w,y+h+8),ink)


def today_weather(image,widget,data,status,theme=DAY,*,paint_glass=True):
    x,y,w,h = TODAY[1]
    if paint_glass:
        glass(image,TODAY[1],theme)
    d = ImageDraw.Draw(image)
    left,right = x+LIST_PAD,x+w-LIST_PAD
    if not data:
        label(d,x+w//2,y+h//2,status,25,510,theme.detail,right-left,'mm')
        return
    code,day = data['code'],data['day']
    desc = condition(code,day) if status=='Current' else 'Delayed'
    reading = temp(data['temp'],widget)
    low,high = (temp(data[key],widget) for key in ('low','high'))
    # Range: one full-width scale leaves room for negative temperatures.
    label(d,left-3,y+69,reading,82,510,theme.text,178)
    symbol(image,right,y+45,code,day,62,max_height=48,right=True)
    label(d,right,y+93,desc,29,550,theme.text,202,'rm')
    cy = y+h-37
    face = font(23,580)
    start = left+math.ceil(face.getlength(low))+16
    end = right-math.ceil(face.getlength(high))-16
    label(d,left,cy,low,23,580,theme.detail)
    label(d,right,cy,high,23,580,theme.detail,80,'rm')
    center = start+round((end-start)*temperature_position(data['low'],data['high'],data['temp']))
    d.rounded_rectangle((start,cy-2,end,cy+2),2,theme.track)
    dot = Image.new('RGBA',(80,80))
    ImageDraw.Draw(dot).ellipse((1,1,78,78),theme.accent,outline=WHITE,width=9)
    dot = dot.resize((18,18),RESAMPLE)
    image.paste(dot,(center-9,cy-9),dot)
