"""Fetch forecasts from Open-Meteo using only the selected coordinates."""
import json
import ssl
import certifi
import math
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime


class DirectRequest(urllib.request.HTTPRedirectHandler):
    """Only send location data to the requested Open-Meteo endpoint."""
    def redirect_request(self, *args, **kwargs):
        return None


def get(host,endpoint,**params):
    url = 'https://'+host+'.open-meteo.com/v1/'+endpoint+'?'+urllib.parse.urlencode(params)
    req = urllib.request.Request(url,headers={'User-Agent':'DashView (home weather display)'})
    with urllib.request.build_opener(DirectRequest,urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=certifi.where()))).open(req,timeout=6) as response:
        limit = 256*1024
        raw = response.read(limit+1)
        if len(raw)>limit:
            raise ValueError('Weather response too large')
        return json.loads(raw)


def forecast(lat,lon):
    data = get('api','forecast',latitude=lat,longitude=lon,timezone='auto',forecast_days=2,
        current='temperature_2m,apparent_temperature,weather_code,is_day,relative_humidity_2m,wind_speed_10m',
        hourly='temperature_2m,weather_code,precipitation_probability,is_day',
        daily='temperature_2m_max,temperature_2m_min')
    c,h,d = data['current'],data['hourly'],data['daily']
    def number(v):
        if type(v) not in (float,int) or not math.isfinite(v) or abs(v)>1000:
            raise ValueError('Invalid weather reading')
        return v
    hours = [(datetime.fromisoformat(t).strftime('%I %p').lstrip('0'),
              number(h['temperature_2m'][i]),number(h['weather_code'][i]),
              number(h['precipitation_probability'][i]),number(h['is_day'][i]))
             for i,t in enumerate(h['time']) if t>c['time']][:5]
    if len(hours)!=5:
        raise ValueError('Incomplete forecast')
    return dict(temp=number(c['temperature_2m']),feels=number(c['apparent_temperature']),
        humidity=number(c['relative_humidity_2m']), wind=number(c['wind_speed_10m']),
        code=number(c['weather_code']),day=number(c['is_day']),hours=hours,
        high=number(d['temperature_2m_max'][0]),low=number(d['temperature_2m_min'][0]),
        local=datetime.fromisoformat(c['time']).strftime('%I:%M %p').lstrip('0'))


class ForecastCache:
    """Bounded, deduplicated background fetches so a slow network never holds the camera."""
    def __init__(self):
        self.lock = threading.Lock()
        self.entries = {}
        self.pool = ThreadPoolExecutor(max_workers=2,thread_name_prefix='weather')

    def fetch(self,key):
        try:
            result = forecast(*key)
        except Exception:
            result = None
        with self.lock:
            old = self.entries[key]
            now = time.monotonic()
            self.entries[key] = (result or old[0],now+(900 if result else 180),
                                 now if result else old[2],False)

    def read(self,widget):
        now = time.monotonic()
        key = (widget.lat, widget.lon)
        with self.lock:
            if key not in self.entries and len(self.entries)>=32:
                free = next((k for k,e in self.entries.items() if not e[3]),None)
                if free is None:
                    return None,'Waiting',5
                del self.entries[free]
            data,due,last,busy = self.entries.get(key,(None,0,0,False))
            if now>=due and not busy:
                self.entries[key] = (data,due,last,True)
                self.pool.submit(self.fetch,key)
                busy = True
        age = now-last
        if age>21600:
            data = None
        # Keep the previous reading while its scheduled refresh is in flight.
        # Flashing 'Delayed' for one poll restarts the live encoder twice.
        delayed = age>=900 and (not busy or age>=915)
        status = ('Delayed' if delayed else 'Current') if data else ('Loading' if busy else 'Unavailable')
        delay = 2 if busy else max(1,math.ceil(due-now))
        return data,status,delay
