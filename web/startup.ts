// Classic script: keep recovery available even if the module graph cannot parse.
;(function () {
  var missingAsset = false
  var ready = false
  var timer = setTimeout(function () { document.documentElement.classList.remove('starting') }, 20000)
  document.documentElement.classList.add('starting')

  function fail() {
    if (ready) return
    clearTimeout(timer)
    document.documentElement.classList.remove('starting')
  }
  function error(event: Event) {
    var node = event.target
    if (node === window) return fail()
    if (node instanceof HTMLScriptElement || node instanceof HTMLLinkElement && node.rel === 'stylesheet') {
      missingAsset = true
      fail()
    }
  }
  window.addEventListener('error', error, true)
  window.addEventListener('unhandledrejection', fail)
  document.addEventListener('DOMContentLoaded', function () {
    document.querySelector<HTMLAnchorElement>('#startup-error a')!.onclick = function (event) {
      event.preventDefault()
      location.reload()
    }
  })
  window.addEventListener('modex-ready', function () {
    clearTimeout(timer)
    ready = true
    window.removeEventListener('error', error, true)
    window.removeEventListener('unhandledrejection', fail)
    // A ready app has recovered from earlier runtime errors, but may still lack CSS.
    if (!missingAsset) document.getElementById('startup-error')!.hidden = true
    document.documentElement.classList.remove('starting')
  }, { once: true })
})()
