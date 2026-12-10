"""Verify home tools and sidebar context actions in the packaged browser."""
import base64
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("layout", Path(__file__).with_name("browser-layout-probe.py"))
layout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)


def menu(session, selector):
    layout.app(session, """
      const target=d.querySelector(arguments[0]);
      target.dispatchEvent(new d.defaultView.MouseEvent('contextmenu',
        {bubbles:true,cancelable:true,clientX:160,clientY:220}));
    """, selector)
    layout.wait_for("Astra context menu opens", lambda: layout.app(session, "return !!d.querySelector('.shell-menu');"))


def choose(session, label):
    return layout.app(session, """
      const row=[...d.querySelectorAll('.shell-menu-item')].find(e=>e.querySelector('.shell-menu-label').textContent===arguments[0]);
      if(!row) throw new Error('Missing menu row '+arguments[0]);row.click();return true;
    """, label)


def rows(session):
    return session.js("return window.__astraHost.Tabs.list({}).then(r=>r.tabs);")


def content(session, script):
    chrome=session.cmd('WebDriver:GetWindowHandle')['value']
    target=session.js("const {NavigableManager}=ChromeUtils.importESModule('chrome://remote/content/shared/NavigableManager.sys.mjs');return NavigableManager.getIdForBrowser(gBrowser.selectedBrowser);")
    session.cmd('WebDriver:SwitchToWindow',{'handle':target,'focus':False})
    session.cmd('Marionette:SetContext',{'value':'content'})
    try:return session.js(script)
    finally:
        session.cmd('Marionette:SetContext',{'value':'chrome'})
        session.cmd('WebDriver:SwitchToWindow',{'handle':chrome,'focus':False})


def check_web_actions(session):
    class Page(layout.BaseHTTPRequestHandler):
        def do_GET(self):
            body=b'''<!doctype html><title>Theme fixture</title><style>:root{color-scheme:light dark}body{background:light-dark(white,#15191f);color:light-dark(black,white)}</style><input id="draft"><p>Theme-aware page</p><script>const m=matchMedia('(prefers-color-scheme:dark)');function update(){document.documentElement.dataset.scheme=m.matches?'dark':'light'}m.addEventListener('change',update);update();</script>'''
            self.send_response(200);self.send_header('Content-Type','text/html');self.end_headers();self.wfile.write(body)
        def log_message(self,*_args):pass
    with layout.ThreadingHTTPServer(('127.0.0.1',0),Page) as server:
        thread=layout.Thread(target=server.serve_forever,daemon=True);thread.start()
        try:
            url=f'http://127.0.0.1:{server.server_port}/'
            source=session.js("return window.__astraHost.Tabs.create({url:arguments[0]}).then(r=>r.astra_tab_id);",[url])
            layout.wait_for('real website loads',lambda:session.js("return gBrowser.selectedBrowser.currentURI.spec===arguments[0]&&!gBrowser.selectedBrowser.webProgress.isLoadingDocument;",[url]))
            content(session,"document.querySelector('#draft').value='keep my draft';")
            layout.app(session,"d.querySelector('.utility-bar button[aria-pressed]').click();")
            layout.wait_for('website switches to light without losing its draft',lambda:content(session,"return document.documentElement.dataset.scheme==='light'&&document.querySelector('#draft').value==='keep my draft';"))
            layout.app(session,"d.querySelector('.utility-bar button[aria-pressed]').click();")
            layout.wait_for('website switches back to dark without a reload',lambda:content(session,"return document.documentElement.dataset.scheme==='dark'&&document.querySelector('#draft').value==='keep my draft';"))
            menu(session,f'[data-astra-tab-id="{source}"] .tab-open');choose(session,'Pin Tab')
            layout.wait_for('pin is reflected by the native tab model',lambda:any(r['astra_tab_id']==source and r['pinned'] for r in rows(session)))
            menu(session,f'[data-astra-tab-id="{source}"] button');choose(session,'Unpin Tab')
            layout.wait_for('unpin restores the regular tab row',lambda:any(r['astra_tab_id']==source and not r['pinned'] for r in rows(session)))
            menu(session,f'[data-astra-tab-id="{source}"] .tab-open');choose(session,'Mute Tab')
            layout.wait_for('a silent website can be muted before playback',lambda:any(r['astra_tab_id']==source and r['muted'] for r in rows(session)))
            menu(session,f'[data-astra-tab-id="{source}"] .tab-open');choose(session,'Unmute Tab')
            layout.wait_for('unmute reaches the native tab',lambda:any(r['astra_tab_id']==source and not r['muted'] for r in rows(session)))
            menu(session,f'[data-astra-tab-id="{source}"] .tab-open');choose(session,'Duplicate Tab')
            layout.wait_for('duplicate preserves the website URL',lambda:sum(r['url']==url for r in rows(session))==2)
            menu(session,f'[data-astra-tab-id="{source}"] .tab-open');choose(session,'Close Duplicate Tabs')
            layout.wait_for('close duplicates keeps the clicked source',lambda:sum(r['url']==url for r in rows(session))==1 and any(r['astra_tab_id']==source for r in rows(session)))
            menu(session,f'[data-astra-tab-id="{source}"] .tab-open');choose(session,'Unload Tab')
            layout.wait_for('unload actually discards the native website tab',lambda:session.js("return [...gBrowser.tabs].find(t=>t.getAttribute('astra-tab-id')===arguments[0])?.hasAttribute('discarded');",[source]))
            session.js("return window.__astraHost.Tabs.select({astra_tab_id:arguments[0]});",[source])
            layout.wait_for('selecting the unloaded tab restores its page',lambda:session.js("return gBrowser.selectedBrowser.currentURI.spec===arguments[0]&&!gBrowser.selectedBrowser.webProgress.isLoadingDocument;",[url]))
            content(session,"document.querySelector('#draft').value='reload me';")
            menu(session,'.browser-sidebar');choose(session,'Reload Selected Tab')
            try:
                layout.wait_for('sidebar reload reloads the selected website',lambda:content(session,"return document.querySelector('#draft')?.value==='';"))
            except AssertionError:
                print('[reload state]',content(session,"return {navigation:performance.getEntriesByType('navigation')[0]?.type,value:document.querySelector('#draft')?.value};"),layout.app(session,"return {active:d.querySelector('.shell').dataset.astraActiveTab,selected:[...d.querySelectorAll('[data-multiselected]')].map(e=>e.dataset.astraTabId)};"),flush=True)
                raise
            session.js("window.__windowsBeforeMove=new Set([...Services.wm.getEnumerator('navigator:browser')]);")
            menu(session,f'[data-astra-tab-id="{source}"] .tab-open');choose(session,'Move Tab');choose(session,'Move to New Window')
            try:
                layout.wait_for('Move to New Window carries the real website into Astra',lambda:session.js("""
                  return [...Services.wm.getEnumerator('navigator:browser')].some(w=>!window.__windowsBeforeMove.has(w)&&
                    w.document.querySelector('.astra-frame')?.dataset.appBooted==='true'&&
                    [...w.gBrowser.tabs].some(t=>t.linkedBrowser.currentURI.spec===arguments[0]));
                """,[url]),timeout=40)
            finally:
                session.js("for(const w of Services.wm.getEnumerator('navigator:browser'))if(!window.__windowsBeforeMove.has(w))w.close();delete window.__windowsBeforeMove;")
        finally:server.shutdown();thread.join()


def check_resize(session):
    layout.app(session,"""
      const h=d.querySelector('.browser-sidebar [role=separator][aria-orientation=vertical]');
      h.dataset.limitMotions='0';h.__originalAnimate=h.animate;
      h.animate=function(...args){this.dataset.limitMotions=String(Number(this.dataset.limitMotions)+1);return this.__originalAnimate(...args);};
    """)
    x,y=layout.app(session,"const h=d.querySelector('.browser-sidebar [role=separator][aria-orientation=vertical]').getBoundingClientRect();return [h.x+h.width/2,h.y+h.height/2];")
    def pointer(*actions):
        session.cmd('WebDriver:PerformActions',{'actions':[{'type':'pointer','id':'limit-mouse','parameters':{'pointerType':'mouse'},'actions':list(actions)}]})
    def move(offset):return {'type':'pointerMove','x':round(x+offset),'y':round(y)}
    try:
        pointer(move(0),{'type':'pointerDown','button':0},move(220))
        layout.wait_for('right resize limit stays clamped and springs',lambda:layout.app(session,"const h=d.querySelector('.browser-sidebar [role=separator][aria-orientation=vertical]');return Number(h.getAttribute('aria-valuenow'))===460&&Number(h.dataset.limitMotions)>=1;"))
        pointer(move(-260))
        try:
            layout.wait_for('left resize limit stays clamped and springs',lambda:layout.app(session,"const h=d.querySelector('.browser-sidebar [role=separator][aria-orientation=vertical]');return d.querySelector('.browser-sidebar').getBoundingClientRect().width===252&&Number(h.dataset.limitMotions)>=2;"))
        except AssertionError:
            print('[limit state]',layout.app(session,"const h=d.querySelector('.browser-sidebar [role=separator][aria-orientation=vertical]');return {width:d.querySelector('.browser-sidebar').getBoundingClientRect().width,motions:h.dataset.limitMotions,aria:h.getAttribute('aria-valuenow')};"),flush=True)
            raise
    finally:
        pointer(move(0),{'type':'pointerUp','button':0})
        layout.app(session,"const h=d.querySelector('.browser-sidebar [role=separator][aria-orientation=vertical]');h.animate=h.__originalAnimate;delete h.__originalAnimate;delete h.dataset.limitMotions;")


def main():
    layout.astra_env.require()
    output=Path(__file__).resolve().parents[2]/"out"/"home-sidebar"
    output.mkdir(parents=True,exist_ok=True)
    (output/'capture.png').unlink(missing_ok=True)
    (output/'Astra Home.html').unlink(missing_ok=True)
    with layout.test_profile(layout="new") as (profile,port), layout.launch(profile,port) as session:
        layout.wait_for("home customization is in the bottom-right", lambda: layout.app(session, """
          const page=d.querySelector('.newtab'),button=d.querySelector('.customize-control');
          if(!page||!button)return false;
          const p=page.getBoundingClientRect(),b=button.getBoundingClientRect();
          return p.bottom-b.bottom<30&&p.right-b.right<30;
        """))
        layout.wait_for("dock has spacing and no duplicate Spaces entry", lambda: layout.app(session, """
          const bar=d.querySelector('.utility-bar');
          return bar&&parseFloat(d.defaultView.getComputedStyle(bar).gap)>=6&&!bar.querySelector('.rail-spaces');
        """))
        menu(session,'.newtab')
        layout.wait_for("home offers Save, Screenshot and Inspect",lambda:layout.app(session,"""
          const labels=[...d.querySelectorAll('.shell-menu-label')].map(e=>e.textContent);
          return ['Save Page As\u2026','Take a Screenshot','Inspect'].every(x=>labels.includes(x));
        """))
        choose(session,'Take a Screenshot')
        layout.wait_for("Astra screenshot preview has real pixels",lambda:session.js("""
          const panel=document.querySelector('.astra-screenshot-panel');
          const canvas=panel?.querySelector('canvas');
          return panel?.open&&canvas?.width>100&&canvas?.height>100;
        """))
        (output/'screenshot.png').write_bytes(base64.b64decode(session.cmd('WebDriver:TakeScreenshot',{'full':False})['value']))
        session.js("""
          window.__pickerDescriptor=Object.getOwnPropertyDescriptor(window,'Cc');
          const path=arguments[0],original=window.Cc;
          Object.defineProperty(window,'Cc',{configurable:true,value:new Proxy({},{get(target,name){
            if(name!=='@mozilla.org/filepicker;1')return original[name];
            return {createInstance(){return {file:{path},init(){},appendFilter(){},open(callback){callback(Ci.nsIFilePicker.returnOK);}};}};
          }})});
          document.querySelector('.astra-screenshot-panel footer button:last-child').click();
        """,[str(output/'capture.png')])
        try:
            layout.wait_for('Save PNG writes a real PNG through the native save path',lambda:session.js("return IOUtils.read(arguments[0]).then(bytes=>bytes[0]===137&&bytes[1]===80&&bytes[2]===78&&bytes[3]===71,()=>false);",[str(output/'capture.png')]))
        except AssertionError:
            print('[save state]',session.js("return {status:document.querySelector('.astra-screenshot-panel [role=status]')?.textContent,io:typeof window.IOUtils,cc:typeof window.Cc,descriptor:window.__pickerDescriptor?.configurable};"),flush=True)
            raise
        session.js("Object.defineProperty(window,'Cc',window.__pickerDescriptor);delete window.__pickerDescriptor;")
        session.js("document.querySelector('.astra-screenshot-panel button').click();")
        layout.wait_for("screenshot close releases its canvas",lambda:session.js("return !document.querySelector('.astra-screenshot-panel');"))
        menu(session,'.newtab')
        choose(session,'Inspect')
        layout.wait_for("home inspector shows real DOM and computed styles",lambda:session.js("""
          const panel=document.querySelector('.astra-home-inspector');
          return panel?.open&&panel.querySelectorAll('.astra-inspector-tree button').length>5&&
            panel.querySelector('pre').textContent.includes('newtab')&&panel.querySelector('dl').textContent.includes('background-color');
        """))
        session.js("document.querySelector('.astra-home-inspector header button:last-child').click();")
        layout.wait_for("home inspector releases its tree on close",lambda:session.js("return !document.querySelector('.astra-home-inspector');"))
        session.js("""
          window.__pickerDescriptor=Object.getOwnPropertyDescriptor(window,'Cc');
          const original=window.Cc;
          const file=Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);file.initWithPath(arguments[0]);
          Object.defineProperty(window,'Cc',{configurable:true,value:new Proxy({},{get(target,name){
            if(name!=='@mozilla.org/filepicker;1')return original[name];
            return {createInstance(){return {file,init(){},appendFilter(){},open(callback){callback(Ci.nsIFilePicker.returnOK);}};}};
          }})});
        """,[str(output/'Astra Home.html')])
        menu(session,'.newtab');choose(session,'Save Page As\u2026')
        layout.wait_for('Save As targets the real home document',lambda:session.js("return IOUtils.readUTF8(arguments[0]).then(text=>text.includes('newtab')&&text.includes('Customize New Tab'),()=>false);",[str(output/'Astra Home.html')]))
        session.js("Object.defineProperty(window,'Cc',window.__pickerDescriptor);delete window.__pickerDescriptor;")
        original=rows(session)[0]['astra_tab_id']
        check_resize(session)
        menu(session,f'[data-astra-tab-id="{original}"] .tab-open')
        choose(session,'New Tab Below')
        below=layout.wait_for("new tab is inserted below the clicked tab",lambda:len(rows(session))==2 and rows(session)[1]['astra_tab_id'])
        menu(session,f'[data-astra-tab-id="{below}"] .tab-open')
        choose(session,'New Tab Above')
        layout.wait_for("new tab above preserves adjacent order",lambda:len(rows(session))==3 and rows(session)[0]['astra_tab_id']==original and rows(session)[2]['astra_tab_id']==below)
        menu(session,'.browser-sidebar')
        choose(session,'Select All Tabs')
        layout.wait_for("Select All highlights all three tab rows",lambda:layout.app(session,"return d.querySelectorAll('.browse-tab[data-multiselected]').length===3;"))
        menu(session,f'[data-astra-tab-id="{below}"] .tab-open')
        choose(session,'Move Tab')
        choose(session,'Move to Start')
        layout.wait_for("Move to Start reorders the actual host tabs",lambda:rows(session)[0]['astra_tab_id']==below)
        menu(session,f'[data-astra-tab-id="{below}"] .tab-open')
        choose(session,'Close Tab')
        layout.wait_for("Close removes the target tab",lambda:all(r['astra_tab_id']!=below for r in rows(session)))
        menu(session,'.browser-sidebar')
        choose(session,'Reopen Closed Tab')
        layout.wait_for("Reopen restores the native session's closed tab",lambda:len(rows(session))==3)
        session.js("""
          window.__themeObserved=false;
          window.__themeObserver=new MutationObserver(()=>{
            if(document.querySelector('[data-theme-reveal]'))window.__themeObserved=true;
          });window.__themeObserver.observe(document.documentElement,{childList:true,subtree:true});
        """)
        layout.app(session,"d.querySelector('.utility-bar button[aria-pressed]').click();")
        layout.wait_for("theme reveal starts from a captured browser frame",lambda:session.js("return window.__themeObserved;"))
        layout.wait_for('theme reveal animates its circular cutout',lambda:session.js("const layer=document.querySelector('[data-theme-reveal]');return layer?.getAnimations().length>0&&getComputedStyle(layer).clipPath.startsWith('polygon(');"))
        layout.wait_for("theme switch reaches the content color scheme",lambda:session.js("return Services.prefs.getIntPref('layout.css.prefers-color-scheme.content-override',-1)===0;"))
        layout.wait_for("theme reveal cleans up after completing",lambda:session.js("return !document.querySelector('[data-theme-reveal]');"))
        session.js("window.__themeObserver.disconnect();delete window.__themeObserver;delete window.__themeObserved;")
        session.js("return window.__astraHost.Settings.set({key:'ui.reduce-motion',value:'true'});")
        layout.wait_for('reduced motion is applied to the app',lambda:layout.app(session,"return d.documentElement.dataset.reduceMotion==='true';"))
        session.js("""
          window.__reducedCapture=false;
          window.__reducedObserver=new MutationObserver(()=>{if(document.querySelector('[data-theme-reveal]'))window.__reducedCapture=true;});
          window.__reducedObserver.observe(document.documentElement,{childList:true,subtree:true});
        """)
        layout.app(session,"d.querySelector('.utility-bar button[aria-pressed]').click();")
        layout.wait_for('reduced-motion theme switch applies without capturing pixels',lambda:layout.app(session,"return d.documentElement.dataset.theme==='light';") and session.js('return !window.__reducedCapture;'))
        layout.app(session,"d.querySelector('.utility-bar button[aria-pressed]').click();")
        layout.wait_for('reduced-motion switch also returns to dark',lambda:layout.app(session,"return d.documentElement.dataset.theme==='dark';"))
        session.js("window.__reducedObserver.disconnect();delete window.__reducedObserver;delete window.__reducedCapture;return window.__astraHost.Settings.set({key:'ui.reduce-motion',value:'false'});")
        (output/'sidebar.png').write_bytes(base64.b64decode(session.cmd('WebDriver:TakeScreenshot',{'full':False})['value']))
        check_web_actions(session)
    return 0


if __name__=='__main__':raise SystemExit(main())
