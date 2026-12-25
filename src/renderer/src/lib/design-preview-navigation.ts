/** Intercept only in-app design previews. Offline file:// and local HTTP pages retain native navigation. */
export const DESIGN_PREVIEW_NAVIGATION_SCRIPT = `(function(){
  var isDesignAsset=window.location.protocol==='design-asset:';
  var isSrcdoc=window.location.href==='about:srcdoc';
  if((!isDesignAsset&&!isSrcdoc)||window.__design_group_nav_active)return;
  window.__design_group_nav_active=true;
  function localHash(rawHref){
    var value=String(rawHref);
    if(value.charAt(0)!=='#')return false;
    var hash=value;
    window.location.hash=hash;
    var id=hash.slice(1);
    try{id=decodeURIComponent(id);}catch(_){}
    var node=document.getElementById(id)||document.getElementsByName(id)[0];
    if(node&&typeof node.scrollIntoView==='function')node.scrollIntoView();
    return true;
  }
  function safeRelativeHref(rawHref){
    var value=String(rawHref);
    if(!value||/^[a-z][a-z\\d+.-]*:/i.test(value)||value.indexOf('//')===0||value.charAt(0)==='/'||/[\\\\\\0-\\x1f\\x7f]/.test(value))return false;
    return true;
  }
  function post(href,rawHref){
    if(!isDesignAsset)return false;
    try{
      if(!safeRelativeHref(href))return false;
      var origin=window.location.origin==='null'
        ? window.location.protocol+'//'+window.location.host
        : window.location.origin;
      var base=origin+window.location.pathname+window.location.search;
      var baseTarget=new URL(base);
      var target=new URL(String(href),base);
      if(target.protocol!=='design-asset:'||target.host!==baseTarget.host)return false;
      var routePath=decodeURIComponent(target.pathname).replace(/^\\/+/, '');
      var segments=routePath.split('/');
      if(!routePath||routePath.indexOf('\\\\')>=0||segments.some(function(segment){return !segment||segment==='.'||segment==='..';}))return false;
      window.parent.postMessage({type:'__design_group_navigate',previewInstanceId:document.documentElement.getAttribute('data-design-preview-instance')||undefined,routePath:routePath,rawHref:rawHref===undefined?String(href):String(rawHref),search:target.search||'',hash:target.hash||''},'*');
      return true;
    }catch(_){return false;}
  }
  function navigate(href){
    if(localHash(href))return true;
    return post(href);
  }
  if(isDesignAsset)window.__designNavigate=function(relPath){return navigate(relPath);};
  window.addEventListener('click',function(e){
    if(e.defaultPrevented)return;
    var el=e.target;
    while(el&&el!==document){
      if(el.localName==='a'&&el.hasAttribute('href')){
        var href=el.getAttribute('href')||'';
        if(el.hasAttribute('download')&&/^(blob:|data:)/i.test(href))return;
        e.preventDefault();
        if(localHash(href))return;
        if(isDesignAsset)post(href);
        return;
      }
      el=el.parentElement;
    }
  },false);
  if(isDesignAsset){
    try{
      var locationProto=Object.getPrototypeOf(window.location);
      var assign=window.location.assign.bind(window.location), replace=window.location.replace.bind(window.location);
      locationProto.assign=function(href){navigate(href);};
      locationProto.replace=function(href){navigate(href);};
    }catch(_){/* Native Location methods can be non-configurable in some engines. */}
    try{
      var push=history.pushState.bind(history), replaceState=history.replaceState.bind(history);
      history.pushState=function(state,title,url){if(url==null){push(state,title,url);return;}navigate(url);};
      history.replaceState=function(state,title,url){if(url==null){replaceState(state,title,url);return;}navigate(url);};
    }catch(_){/* Native History methods can be non-configurable in some engines. */}
  }
  window.addEventListener('submit',function(e){
    if(e.defaultPrevented)return;
    var form=e.target;
    e.preventDefault();
    if(isDesignAsset&&form&&form.getAttribute){
      var action=form.getAttribute('action');
      if(action)post(action);
    }
  },false);
})();`
