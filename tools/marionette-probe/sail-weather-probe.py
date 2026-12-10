"""Verify radial sail fragments, saved weather city and live weather presentation."""
import base64
import importlib.util
import json
from pathlib import Path
import time

spec = importlib.util.spec_from_file_location("layout", Path(__file__).with_name("browser-layout-probe.py"))
layout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)


def setting(session, key, value):
    session.js("return Services.astraHost.Settings.set({key:arguments[0],value:arguments[1]});", [key, value])


def capture(session, path):
    path.write_bytes(base64.b64decode(session.cmd("WebDriver:TakeScreenshot", {"full":False})["value"]))


def main():
    layout.astra_env.require()
    output=Path(__file__).resolve().parents[2]/"out"/"sail-weather"
    output.mkdir(parents=True, exist_ok=True)
    with layout.test_profile(layout="new") as (profile, port):
        with layout.launch(profile, port) as session:
            layout.wait_for("the stronger sail is running", lambda: layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.running === 'true';"))
            layout.app(session, "d.querySelector('[data-sail]').dispatchEvent(new d.defaultView.PointerEvent('pointerenter',{pointerType:'mouse'}));")
            time.sleep(.7)
            points=layout.app(session, """
                const svg=d.querySelector('[data-sail] svg');
                const center=new DOMPoint(128,126).matrixTransform(svg.getScreenCTM());
                const points=[...d.querySelectorAll('[data-sail-piece]')].filter(e=>![2,5].includes(Number(e.dataset.sailPiece))).map(e=>{
                  const i=Number(e.dataset.sailPiece);
                  return new DOMPoint(93+i%3*36,36+Math.floor(i/3)*36).matrixTransform(e.getScreenCTM());
                });
                const canvas=d.querySelector('.newtab').getBoundingClientRect();
                return {spanX:Math.max(...points.map(p=>p.x))-Math.min(...points.map(p=>p.x)),spanY:Math.max(...points.map(p=>p.y))-Math.min(...points.map(p=>p.y)),width:canvas.width,height:canvas.height,left:points.filter(p=>p.x<center.x-16).length,right:points.filter(p=>p.x>center.x+16).length,
                  above:points.filter(p=>p.y<center.y-16).length,below:points.filter(p=>p.y>center.y+16).length};
            """)
            assert min(points[key] for key in ("left","right","above","below"))>=3, points
            assert points["spanX"] > points["width"]*.6 and points["spanY"] > points["height"]*.6, points
            print("PASS visible fragments scatter on every side " + json.dumps(points),flush=True)
            capture(session, output/"scatter.png")
            layout.app(session, "d.querySelector('[data-sail]').dispatchEvent(new d.defaultView.PointerEvent('pointerleave',{pointerType:'mouse'}));")
            layout.wait_for("radial pieces reconstruct and sailing resumes",lambda:layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.phase === 'sailing';"))
            session.js("return Services.astraHost.Commands.run({id:'settings.general'});")
            layout.wait_for("New Tab settings is reachable",lambda:layout.app(session,"""
                const button=[...d.querySelectorAll('.settings-nav-item')].find(e=>e.textContent.trim()==='New Tab');
                if(!button)return false;button.click();return true;
            """))
            layout.wait_for("city search uses the real settings form",lambda:layout.app(session,"""
                const field=d.querySelector('[data-setting="ntp.weather-city"] input');
                if(!field)return false;field.value='Berlin';field.dispatchEvent(new d.defaultView.Event('input',{bubbles:true}));
                field.closest('form').requestSubmit();return true;
            """))
            layout.wait_for("live geocoding returns matching cities",lambda:layout.app(session,
                "return !!d.querySelector('.weather-city li button');"),timeout=20)
            layout.app(session,"d.querySelector('.weather-city li button').click();")
            stored=layout.wait_for("the selected city is stored by the native settings route",lambda:session.js(
                "return Services.prefs.getStringPref('astra.settings.ui.newtab-weather-place','');"))
            place=json.loads(stored)
            assert place["country"]=="DE",place
            capture(session, output/"settings.png")
            session.js("return Services.astraHost.Commands.run({id:'browser.return'});")
            layout.wait_for("the live forecast drives the visible sail",lambda:layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.weatherStatus === 'ready';"),timeout=25)
            capture(session, output/"live.png")
            nws=layout.app(session,"""
                return d.defaultView.fetch('https://api.weather.gov/alerts/active?point=41.88,-87.63&event=Tornado%20Warning',{
                  credentials:'omit',referrerPolicy:'no-referrer',headers:{Accept:'application/geo+json'},signal:AbortSignal.timeout(8000)
                }).then(async response=>({ok:response.ok,features:Array.isArray((await response.json()).features)}));
            """)
            assert nws['ok'] and nws['features'],nws
            print("PASS the live official NWS warning endpoint responds",flush=True)

            layout.app(session,"""
                const w=d.defaultView;
                w.__sailOriginalFetch=w.fetch;
                w.__sailWeatherCalls=0;
                w.__sailCode=0;w.__sailWind=5;w.__sailFailure=false;
                w.fetch=async(input,init)=>{
                  const url=String(input);
                  if(!url.includes('api.open-meteo.com')&&!url.includes('api.weather.gov'))return w.__sailOriginalFetch(input,init);
                  w.__sailWeatherCalls++;
                  if(w.__sailFailure)throw new Error('Weather fixture offline');
                  const now=Date.now();
                  const data=url.includes('api.weather.gov')?{features:[{properties:{event:'Tornado Warning',status:'Actual',onset:new Date(now-60000).toISOString(),expires:new Date(now+60000).toISOString()}}]}:
                    {current:{time:new Date().toISOString(),weather_code:w.__sailCode,wind_speed_10m:w.__sailWind,wind_gusts_10m:w.__sailWind}};
                  return new w.Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});
                };
            """)
            for kind,code,wind,country in [("rain",63,5,"DE"),("snow",75,5,"DE"),("wind",0,35,"DE"),("storm",95,15,"DE"),("tornado",95,25,"US")]:
                setting(session,"ui.newtab-weather-place","")
                layout.wait_for("clearing the city stops the previous weather",lambda:layout.app(session,
                    "return d.querySelector('[data-sail]')?.dataset.weatherStatus === 'unset';"))
                layout.app(session,"d.defaultView.__sailCode=arguments[0];d.defaultView.__sailWind=arguments[1];",code,wind)
                selected={**place,"country":country}
                setting(session,"ui.newtab-weather-place",json.dumps(selected))
                layout.wait_for(f"verified weather fixture displays {kind}",lambda:layout.app(session,
                    "return d.querySelector('[data-sail]')?.dataset.weather === arguments[0];",kind))
                capture(session,output/f"{kind}.png")
            calls=layout.app(session,"return d.defaultView.__sailWeatherCalls;")
            setting(session,"ui.newtab-sail-motion","false")
            layout.wait_for("disabling motion removes the weather layer",lambda:layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.active === 'false' && !d.querySelector('[data-sail] .weather');"))
            time.sleep(.2)
            assert layout.app(session,"return d.defaultView.__sailWeatherCalls;")==calls
            print("PASS motion off stops weather requests",flush=True)
            setting(session,"ui.newtab-weather-place","")
            setting(session,"ui.newtab-sail-motion","true")
            layout.app(session,"d.defaultView.__sailFailure=true;")
            setting(session,"ui.newtab-weather-place",stored)
            layout.wait_for("an unavailable feed keeps neutral sailing",lambda:layout.app(session,"""
                const sail=d.querySelector('[data-sail]');return sail?.dataset.weatherStatus==='unavailable'&&sail.dataset.weather==='calm';
            """))
            setting(session,"ui.newtab-weather-place","")
            layout.wait_for("cleared location removes weather effects",lambda:layout.app(session,
                "return d.querySelector('[data-sail]')?.dataset.weatherStatus === 'unset';"))
            layout.app(session,"d.defaultView.fetch=d.defaultView.__sailOriginalFetch;")
            setting(session,"ui.newtab-weather-place",stored)
        with layout.launch(profile,port) as session:
            restored=session.js("return Services.prefs.getStringPref('astra.settings.ui.newtab-weather-place','');")
            assert json.loads(restored)==place
            print("PASS the chosen city survives restart",flush=True)
    return 0


if __name__=="__main__":raise SystemExit(main())
