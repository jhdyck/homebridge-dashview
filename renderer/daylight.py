"""Local sunrise and sunset, independent of weather refreshes and connectivity."""
from calendar import isleap
from math import ceil, acos, cos, pi, radians, sin


def appearance(now, widgets, mode='auto', default_location=None):
    """Return a night fraction and seconds until the next check.

    NOAA solar equations, https://gml.noaa.gov/grad/solcalc/solareqns.PDF
    Use local solar noon so near-midnight events and DST don't shift the fade.
    """
    if mode != 'auto':
        return int(mode=='dark'),3600
    location = next((w for w in widgets if w.kind=='weather'),default_location)
    lat,lon = (location.lat,location.lon) if location else (43.4643,-80.5204)
    minute = now.hour*60+now.minute+(now.second+now.microsecond/1e6)/60-now.utcoffset().total_seconds()/60
    day = now.timetuple().tm_yday-1+(minute+4*lon)//1440
    a = 2*pi*day/(366 if isleap(now.year) else 365)
    eq = 229.18*(.000075+.001868*cos(a)-.032077*sin(a)-.014615*cos(2*a)-.040849*sin(2*a))
    dec = (.006918-.399912*cos(a)+.070257*sin(a)-.006758*cos(2*a)
           +.000907*sin(2*a)-.002697*cos(3*a)+.00148*sin(3*a))
    lat = radians(lat)
    angle = (cos(radians(90.833))-sin(lat)*sin(dec))/max(1e-9,cos(lat)*cos(dec))
    if abs(angle)>=1:
        return int(angle>0),600
    half_day = acos(angle)*720/pi
    distance = abs((minute+4*lon+eq)%1440-720)-half_day
    # Publish a single, coherent palette. Live viewers crossfade complete
    # frames, so snapshots never sample a partially recoloured dashboard.
    return int(distance>=0),max(1,min(600,ceil(abs(distance)*60)))
