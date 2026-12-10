"""Verify top-of-sidebar spaces and the New layout creator action."""
import base64
import importlib.util
from pathlib import Path

spec=importlib.util.spec_from_file_location("layout",Path(__file__).with_name("browser-layout-probe.py"))
layout=importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)


def main():
    layout.astra_env.require()
    output=Path(__file__).resolve().parents[2]/"out"/"space-top"
    output.mkdir(parents=True,exist_ok=True)
    with layout.test_profile(layout="new") as (profile,port):
        with layout.launch(profile,port) as session:
            layout.wait_for("spaces are above essentials and the tab list",lambda:layout.app(session,"""
                const bar=d.querySelector('.space-bar'),sites=d.querySelector('.sidebar-pinned-sites');
                return bar&&sites&&bar.getBoundingClientRect().bottom<=sites.getBoundingClientRect().top&&
                  !!bar.querySelector('.space-new-space[aria-label="New Space"]');
            """))
            original=layout.app(session,"return d.querySelector('.space-name').textContent.trim();")
            layout.app(session,"d.querySelector('.space-new-space').click();")
            layout.wait_for("the space plus opens the native-backed space editor",lambda:layout.app(session,"""
                return !!d.querySelector('.space-panel[data-open="true"] .editor-name')&&
                  d.querySelector('.space-name').textContent.trim()!==arguments[0];
            """,original))
            layout.wait_for("the creator dialog fits below its top anchor",lambda:layout.app(session,"""
                const panel=d.querySelector('.space-panel[data-open="true"]').getBoundingClientRect();
                return panel.top>=0&&panel.bottom<=d.defaultView.innerHeight;
            """))
            layout.wait_for("the space editor finishes its entrance at full opacity",lambda:layout.app(session,"""
                const panel=d.querySelector('.space-panel[data-open=true]');
                if(!panel)return false;
                for(let node=panel;node;node=node.parentElement)if(Number(d.defaultView.getComputedStyle(node).opacity)!==1)return false;
                return true;
            """))
            (output/"editor.png").write_bytes(base64.b64decode(session.cmd("WebDriver:TakeScreenshot",{"full":False})["value"]))
            layout.app(session,"""
                const field=d.querySelector('.editor-name');field.value='Planning';
                field.dispatchEvent(new d.defaultView.Event('input',{bubbles:true}));field.closest('form').requestSubmit();
            """)
            layout.wait_for("the newly created space saves its name",lambda:layout.app(session,
                "return d.querySelector('.space-name')?.textContent.trim()==='Planning'&&!d.querySelector('.space-panel[data-open=true]');"))
            layout.wait_for("dialog completion restores focus to the creator",lambda:layout.app(session,
                "return d.activeElement===d.querySelector('.space-new-space');"))
            layout.app(session,"d.querySelector('.space-chip').click();")
            layout.wait_for("the switcher contains both the original and created spaces",lambda:layout.app(session,"""
                const names=[...d.querySelectorAll('.switch-name')].map(e=>e.textContent.trim());
                return names.includes(arguments[0])&&names.includes('Planning');
            """,original))
            layout.app(session,"""
                [...d.querySelectorAll('.switch-pick')].find(e=>e.querySelector('.switch-name')?.textContent.trim()===arguments[0]).click();
            """,original)
            layout.wait_for("the top selector switches back to the original space",lambda:layout.app(session,
                "return d.querySelector('.space-name')?.textContent.trim()===arguments[0];",original))
            before=layout.app(session,"return d.querySelectorAll('.browse-tab').length;")
            layout.app(session,"d.querySelector('.new-tab-row').click();")
            layout.wait_for("the separate New tab row still creates a tab",lambda:layout.app(session,
                "return d.querySelectorAll('.browse-tab').length===arguments[0]+1;",before))
            (output/"sidebar.png").write_bytes(base64.b64decode(session.cmd("WebDriver:TakeScreenshot",{"full":False})["value"]))
            try:
                layout.wait_for("the debounced native save contains the new space name",lambda:session.js("""
                    return Services.astraHost.Boot.coreCall({name:'session.load',payload:{name:'organisation'}}).then(reply=>{
                      try{return JSON.parse(reply.payload?.snapshot??'null')?.spaces.some(space=>space.name==='Planning');}catch{return false;}
                    });
                """))
            except AssertionError:
                print(session.js("""
                  return Services.astraHost.Boot.coreCall({name:'session.load',payload:{name:'organisation'}}).then(reply=>({reply,status:window.__astraHost.Metadata.status(),spaces:window.__astraHost.__spacesState()}));
                """),flush=True)
                raise

        with layout.launch(profile,port) as session:
            layout.wait_for("the restored sidebar has its active space",lambda:layout.app(session,
                "return !!d.querySelector('.space-name')?.textContent.trim();"))
            layout.app(session,"d.querySelector('.space-chip').click();")
            try:
                layout.wait_for("the created space survives restart",lambda:layout.app(session,
                    "return [...d.querySelectorAll('.switch-name')].some(e=>e.textContent.trim()==='Planning');"))
            except AssertionError:
                print(layout.app(session,"return {names:[...d.querySelectorAll('.switch-name')].map(e=>e.textContent.trim()),active:d.querySelector('.space-name')?.textContent};"),flush=True)
                raise
    return 0


if __name__=='__main__':raise SystemExit(main())
