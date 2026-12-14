/* global $ */

window.__s2Common = window.__s2Common || {}

// Pre-fill handoff for a new config node's Name, keyed per config type to avoid cross-type leaks.
window.__s2Common._pendingConfigNames = window.__s2Common._pendingConfigNames || {}

window.__s2Common.setPendingConfigName = function (configType, name) {
  window.__s2Common._pendingConfigNames[configType] = name
}

window.__s2Common.takePendingConfigName = function (configType) {
  const name = window.__s2Common._pendingConfigNames[configType]
  delete window.__s2Common._pendingConfigNames[configType]
  return name
}

window.__s2Common.generateUuid = function () {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = Math.random() * 16 | 0
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16)
  })
}

// Same patterns Node-RED uses to substitute a whole property value from the node's environment
// (e.g. a subflow instance property) before the node starts: ${NAME}, and the older $(NAME).
window.__s2Common.isEnvRef = function (value) {
  return /^\$\{\S+\}$/.test(value) || /^\$\(\S+\)$/.test(value)
}

// Node-RED keeps a pasted s2-rm on the original's s2-rm-config, so both would send the same
// resource ID and the runtime refuses one. Returns the id of another s2-rm using rmConfigId.
window.__s2Common.rmConfigSharedBy = function (RED, node, rmConfigId) {
  if (!rmConfigId) return null
  let other = null
  RED.nodes.eachNode(function (n) {
    if (n.type === 's2-rm' && n.id !== node.id && n.rmConfig === rmConfigId) {
      other = n.id
      return false
    }
  })
  return other
}

// The editor validates a node only when that node is added or edited, but whether an s2-rm
// shares its s2-rm-config depends on the other s2-rm nodes. So when one is added, removed or
// edited, check them all again: deleting the old tab after an "Import copy" would otherwise
// leave the copy marked invalid until it was opened, and undoing that delete leave it valid.
// One pass after the events, so an import or a load of many s2-rm nodes costs a single pass.
window.__s2Common.watchSharedRmConfigs = function (RED) {
  if (window.__s2Common._watchingSharedRmConfigs) return
  window.__s2Common._watchingSharedRmConfigs = true

  let scheduled = false
  const revalidateAll = function () {
    scheduled = false
    RED.nodes.eachNode(function (n) {
      if (n.type === 's2-rm') {
        RED.editor.validateNode(n)
        n.dirty = true
      }
    })
    RED.view.redraw()
  }
  const schedule = function (node) {
    if (node.type !== 's2-rm' || scheduled) return
    scheduled = true
    window.setTimeout(revalidateAll, 0)
  }
  RED.events.on('nodes:add', schedule)
  RED.events.on('nodes:remove', schedule)
  RED.events.on('nodes:change', schedule)
}

// A CEM tells resources apart by resource ID only, and copy-paste or a repeated import copies the
// ID along with the rest of the node - so an ID another S2 node already holds must be replaced.
// An environment variable reference resolves per subflow instance at runtime, so it is kept.
window.__s2Common.resourceIdNeedsReplacing = function (RED, node) {
  if (!node.resourceId) return true
  if (window.__s2Common.isEnvRef(node.resourceId)) return false
  let taken = false
  const check = function (other) {
    if (other.id !== node.id &&
        (other.type === 's2-resource' || other.type === 's2-rm-config') &&
        other.resourceId === node.resourceId) {
      taken = true
      return false
    }
  }
  RED.nodes.eachNode(check)
  if (!taken) RED.nodes.eachConfig(check)
  return taken
}

// Any UUID version: s2python types resource_id as Python's uuid.UUID, which accepts them all.
window.__s2Common.isUuid = function (value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

// The S2 ID schema's pattern, anchored - the schema's own is unanchored, so taken literally it
// accepts any string containing two valid characters. Empty is allowed: oneditsave fills it in.
window.__s2Common.validateResourceId = function (RED, node, value) {
  if (!value || window.__s2Common.isEnvRef(value)) return true
  if (!/^[a-zA-Z0-9\-_:]{2,64}$/.test(value)) {
    return 'Resource ID must be 2-64 characters: letters, digits, "-", "_" or ":"'
  }
  if (window.__s2Common.resourceIdNeedsReplacing(RED, { id: node.id, resourceId: value })) {
    return 'Resource ID is already used by another S2 resource'
  }
  return true
}

// nodes:add rather than a node definition's onadd: onadd only runs for nodes landing on the
// active tab, so an import that brings its own tab (every shipped example, any exported flow)
// would keep duplicate IDs. nodes:add also fires when the editor loads or reloads the deployed
// flows, which must be left alone - a deployed duplicate is reported by the runtime instead. Only
// user additions arrive marked changed: the palette sets it, and paste and imports use markChanged.
window.__s2Common.watchResourceIds = function (RED) {
  if (window.__s2Common._watchingResourceIds) return
  window.__s2Common._watchingResourceIds = true

  RED.events.on('nodes:add', function (node) {
    if (!node.changed) return
    if (node.type !== 's2-resource' && node.type !== 's2-rm-config') return
    if (window.__s2Common.resourceIdNeedsReplacing(RED, node)) {
      node.resourceId = window.__s2Common.generateUuid()
    }
  })
}

// Same as src/lib/s2/behaviour-version.ts: a node's version is the release whose behaviour it has,
// compared as numbers per dotted part ('0.10.0' > '0.9.7'). Missing or unreadable = oldest.
window.__s2Common.versionAtLeast = function (version, minimum) {
  if (typeof version !== 'string' || !/^\d+(\.\d+)*$/.test(version)) return false
  const have = version.split('.').map(Number)
  const want = minimum.split('.').map(Number)
  for (let i = 0; i < Math.max(have.length, want.length); i++) {
    const diff = (have[i] || 0) - (want[i] || 0)
    if (diff !== 0) return diff > 0
  }
  return true
}

// Keeps a dialog's Update or Done button $ok disabled until a delayed check of its values passes,
// and shows the check's errors, if any, in $err. check(done) calls done({ valid, errors }). Pass
// the button and error box found in oneditprepare, and let check read inputs captured there with
// val(). The timer may fire after the dialog closed, or while the "..." JSON editor has it
// detached: then a lookup by id finds nothing, typedInput() throws, and another dialog's button
// may have that id.
window.__s2Common.validationGate = function ($ok, $err, check) {
  let timer = null
  let seq = 0

  function set (result) {
    const valid = !!result.valid
    $ok.prop('disabled', !valid).toggleClass('ui-state-disabled', !valid)
    const errors = result.errors || []
    if (valid || errors.length === 0) {
      $err.hide()
    } else {
      $err.empty()
      errors.forEach(function (e) { $('<div>').text(e).appendTo($err) })
      $err.show()
    }
  }

  return {
    schedule: function () {
      const mine = ++seq
      // No saving until these values pass.
      $ok.prop('disabled', true).addClass('ui-state-disabled')
      clearTimeout(timer)
      timer = setTimeout(function () {
        check(function (result) {
          if (mine === seq) set(result)
        })
      }, 400)
    },
    // For values that are valid by construction; drops a check still under way.
    pass: function () {
      seq++
      clearTimeout(timer)
      set({ valid: true })
    }
  }
}

window.__s2Common.initializeTooltips = function () {
  $('.s2-tooltip-container').remove()
  $('.s2-form .tooltip-icon').off('mouseenter.s2 mouseleave.s2')

  $('.s2-form .tooltip-icon').on('mouseenter.s2', function () {
    const $icon = $(this)
    const tooltipText = $icon.attr('data-tooltip')
    if (!tooltipText) return

    const $tooltip = $('<div class="s2-tooltip-container"></div>').text(tooltipText)
    $('body').append($tooltip)

    const iconOffset = $icon.offset()
    const tooltipHeight = $tooltip.outerHeight()
    const tooltipWidth = $tooltip.outerWidth()

    $tooltip.css({
      top: iconOffset.top - tooltipHeight - 8,
      left: iconOffset.left - (tooltipWidth / 2) + ($icon.outerWidth() / 2)
    })

    $icon.data('s2-tooltip', $tooltip)
  })

  $('.s2-form .tooltip-icon').on('mouseleave.s2', function () {
    const $icon = $(this)
    const $tooltip = $icon.data('s2-tooltip')
    if ($tooltip) {
      $tooltip.remove()
      $icon.removeData('s2-tooltip')
    }
  })
}

// S2 Connect: shows, and makes, the pairing of the RM that rm() describes ({ id, brand,
// modelName, userDefinedName }) with the CEM picked in cemSelect, if that CEM uses S2 Connect.
// Returns the function that shows the pairing again, e.g. after the resource ID changed.
window.__s2Common.initS2ConnectPairing = function (RED, section, cemSelect, rm) {
  const $section = $(section)
  const $state = $section.find('.s2-connect-state')
  const $code = $section.find('.s2-connect-code')
  const $pair = $section.find('.s2-connect-pair')
  const apiUrl = (RED.settings.apiRootUrl || '') + 's2/s2-connect/'
  let pairing = false

  function cem () {
    const config = RED.nodes.node($(cemSelect).val())
    return config && config.connection === 's2connect' ? config : null
  }

  function showPaired (server) {
    $state.text('Paired with ' + [server.brand, server.modelName, server.userDefinedName].filter(Boolean).join(' '))
  }

  function refresh () {
    const config = cem()
    $section.toggle(!!config)
    // A Pair in progress shows its own result
    if (!config || pairing) return
    const id = rm().id
    $state.text('Not paired')
    $.getJSON(apiUrl + 'pairing/' + encodeURIComponent(id)).done(function (found) {
      // An answer for a resource ID or CEM that has changed since is not this node's pairing
      const now = cem()
      if (pairing || rm().id !== id || !now || now.pairingUrl !== config.pairingUrl) return
      if (found.server && found.pairingUrl === config.pairingUrl) showPaired(found.server)
    })
  }

  $pair.on('click', function () {
    const id = rm().id
    const pairingUrl = cem().pairingUrl
    pairing = true
    $state.text('Pairing...')
    $pair.prop('disabled', true)
    $.ajax({
      url: apiUrl + 'pair',
      type: 'POST',
      contentType: 'application/json',
      data: JSON.stringify({ pairingUrl: pairingUrl, pairingCode: $code.val(), rm: rm() })
    }).done(function (result) {
      $code.val('')
      if (changed()) return
      showPaired(result.server)
    }).fail(function (xhr) {
      if (changed()) return
      $state.text('Pairing failed: ' + ((xhr.responseJSON && xhr.responseJSON.error) || xhr.statusText))
    }).always(function () {
      pairing = false
      $pair.prop('disabled', false)
      // The result is for another resource ID or CEM than the dialog now shows: show this one's
      if (changed()) refresh()
    })

    function changed () {
      const now = cem()
      return rm().id !== id || !now || now.pairingUrl !== pairingUrl
    }
  })
  $(cemSelect).on('change', refresh)
  refresh()
  return refresh
}
