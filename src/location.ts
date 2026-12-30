export interface Place {location:string, lat:number, lon:number, zone:string}
function fold(text:string) {
  return text.normalize('NFD').replace(/\p{Mark}/gu,'').trim().toLowerCase();
}

export function candidates(rows:any[], input:string):Place[] {
  const parts=input.split(',').map(fold);
  const places:Place[]=[];
  for(const row of rows){
    const {name,admin1,country,country_code,latitude:lat,longitude:lon,timezone:zone}=row;
    if(!name || !country || !zone || !Number.isFinite(lat) || !Number.isFinite(lon) ||
       Math.abs(lat)>90 || Math.abs(lon)>180) continue;
    try { new Intl.DateTimeFormat('en',{timeZone:zone}); } catch { continue; }
    const fields=[name,admin1,country,country_code].filter(Boolean).map(fold);
    if(!parts.every(s=>fields.some(f=>f.startsWith(s)))) continue;
    const location=[name,admin1,country].filter(Boolean).join(', ');
    places.push({location,lat,lon,zone});
  }
  return places;
}

export async function lookup(input:string,signal?:AbortSignal) {
  const name=input.split(',')[0].trim();
  if(name.length<2 || name.length>100) return [];
  const params=new URLSearchParams({name,language:'en',count:'100'});
  const country=input.split(',')[2]?.trim();
  if(country){
    const names=new Intl.DisplayNames(['en'],{type:'region'});
    for(let a=65;a<=90;a++) for(let b=65;b<=90;b++){
      const code=String.fromCharCode(a,b);
      if(fold(country)===fold(names.of(code)||code) || country.toUpperCase()===code) params.set('countryCode',code);
    }
  }
  const response=await fetch('https://geocoding-api.open-meteo.com/v1/search?'+params,
    {redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(8000)]):AbortSignal.timeout(8000)});
  if(!response.ok) throw Error('City lookup unavailable');
  return candidates((await response.json() as any).results||[],input);
}

export function select(places:Place[],input:string) {
  const exact=places.filter(p=>fold(p.location)===fold(input));
  if(exact.length===1) return exact[0];
  const byCity=places.filter(p=>fold(p.location.split(',')[0])===fold(input.split(',')[0]));
  return byCity.length===1 ? byCity[0] : undefined;
}
