// Plan §3.6: one static page, no React, no build step. Every piece of
// agent-produced text (a turn's prompt, a turn's published artifact
// output) is rendered EXCLUSIVELY via `textContent` -- never
// `innerHTML`, never a template-string interpolation into markup. This
// is the actual sanitisation guarantee the plan asks for ("strict
// sanitisation of any agent-produced Markdown/HTML rendered in the
// exchange-thread view -- every artifact is untrusted content"): rather
// than parsing agent content as HTML/Markdown and then trying to strip
// out anything dangerous (a allowlist/denylist that can always miss a
// case), it is simply never interpreted as markup at all, at any point,
// so there is no code path for it to execute script or alter the page's
// own structure regardless of what it contains.
export function renderPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentFlock</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 0; padding: 1.5rem; max-width: 1040px; margin-inline: auto; line-height: 1.45; }
  h1 { font-size: 1.5rem; margin-bottom: 0.15rem; }
  h3 { margin-bottom: 0.35rem; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .tagline { margin: 0 0 0.75rem; opacity: 0.78; }
  .help { border: 1px solid #2563eb55; background: #2563eb0d; border-radius: 10px; padding: 0.8rem 1rem; margin: 1rem 0; }
  .help > summary { cursor: pointer; font-weight: 700; }
  .help-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0.75rem; margin-top: 0.8rem; }
  .help-card { border: 1px solid #8884; background: #8881; border-radius: 8px; padding: 0.7rem; min-width: 0; }
  .help-card h3 { font-size: 0.9rem; margin-top: 0; }
  .help-card p, .help-card li { font-size: 0.8rem; }
  .help-card pre { background: #1111; border-radius: 6px; padding: 0.55rem; overflow-x: auto; white-space: pre-wrap; word-break: break-word; font-size: 0.75rem; }
  .copy-row { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
  .copy-button { font-size: 0.7rem; padding: 0.15rem 0.45rem; }
  .configured-example { font-size: 0.8rem; border-left: 3px solid #16a34a; padding-left: 0.6rem; margin-top: 0.7rem; }
  .dashboard-heading { margin: 1.2rem 0 0.2rem; }
  .group { border: 1px solid #8884; border-radius: 8px; padding: 0.75rem 1rem; margin-block: 0.75rem; }
  .group h2 { margin: 0 0 0.25rem 0; font-size: 1rem; }
  .chip { display: inline-block; padding: 0.1rem 0.5rem; border-radius: 999px; font-size: 0.75rem; margin-right: 0.4rem; }
  .chip.running { background: #16a34a33; color: #16a34a; }
  .chip.stopped { background: #6b728033; color: #6b7280; }
  .chip.mode { background: #2563eb33; color: #2563eb; }
  .stage { border-top: 1px solid #8882; margin-top: 0.5rem; padding-top: 0.5rem; }
  .turn { background: #8881; border-radius: 6px; padding: 0.5rem; margin: 0.35rem 0; }
  .turn .role { font-weight: 600; font-size: 0.8rem; }
  .turn pre { white-space: pre-wrap; word-break: break-word; font-size: 0.8rem; margin: 0.25rem 0 0 0; }
  .pending { background: #f59e0b22; border: 1px solid #f59e0b88; border-radius: 6px; padding: 0.5rem; margin: 0.5rem 0; }
  button { cursor: pointer; border-radius: 6px; border: 1px solid #8886; background: #8881; padding: 0.3rem 0.7rem; margin-right: 0.4rem; }
  #status-line { font-size: 0.85rem; opacity: 0.75; }
  .state-note { font-size: 0.75rem; opacity: 0.7; font-style: italic; }
</style>
</head>
<body>
<h1>AgentFlock</h1>
<p class="tagline">Coordinate builder and reviewer CLI agents as durable groups. Milestone review is the safe default; round and turn control are available when you want to micromanage.</p>
<div id="status-line">loading…</div>
<details class="help" open>
  <summary>How to use AgentFlock</summary>
  <div id="configured-example" class="configured-example">Loading configured groups…</div>
  <div class="help-grid">
    <section class="help-card">
      <div class="copy-row"><h3>1. Start the control plane</h3><button class="copy-button" data-copy-target="example-start">Copy</button></div>
      <p>Run this in the repository containing <code>.agentflock/config.yaml</code>. Keep the terminal alive.</p>
      <pre id="example-start">export OPENROUTER_API_KEY=your-key
npx agentflock doctor
npx agentflock up</pre>
      <p>The command prints a fresh, single-use local URL. Desktop-browser launch is opt-in with <code>--open true</code>.</p>
    </section>
    <section class="help-card">
      <div class="copy-row"><h3>2. Launch work</h3><button class="copy-button" data-copy-target="example-run">Copy</button></div>
      <p>Start one group or a multi-group flock from another terminal.</p>
      <pre id="example-run">npx agentflock run &lt;group&gt;
npx agentflock flock &lt;flock&gt;
npx agentflock status &lt;group&gt;</pre>
      <p>Use a meaningful run ID when you need stable automation: <code>--run-id release-42</code>.</p>
    </section>
    <section class="help-card">
      <h3>3. Choose the review cadence</h3>
      <ul>
        <li><strong>Milestone</strong> (default): review one consolidated result per milestone.</li>
        <li><strong>Round</strong>: approve each builder↔reviewer cycle.</li>
        <li><strong>Turn</strong>: inspect or edit every agent task before dispatch.</li>
      </ul>
      <p>Switch cadence on an active run below. A temporary turn-level override can automatically revert when the current milestone ends.</p>
    </section>
    <section class="help-card">
      <div class="copy-row"><h3>4. Recover or intervene</h3><button class="copy-button" data-copy-target="example-recover">Copy</button></div>
      <pre id="example-recover">npx agentflock logs &lt;group&gt; &lt;run-id&gt;
npx agentflock attach &lt;group&gt;
npx agentflock stop &lt;group&gt;</pre>
      <p><strong>Steer</strong> adds guidance to both agents. <strong>Cancel turn</strong> interrupts current work. <strong>Kill</strong> is the destructive last tier. Durable history remains after restart.</p>
    </section>
  </div>
</details>
<h2 class="dashboard-heading">Live groups and flocks</h2>
<div id="app"></div>
<script>
(function () {
  'use strict';
  var csrfToken = null;

  function el(tag, props, children) {
    var e = document.createElement(tag);
    if (props) for (var k in props) {
      if (k === 'class') e.className = props[k];
      else if (k === 'onclick') e.addEventListener('click', props[k]);
      else e.setAttribute(k, props[k]);
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return e;
  }

  // Agent-produced text ONLY ever reaches the DOM through this -- a
  // <pre> whose content is set via textContent, never innerHTML. See
  // this file's own top-of-file doc for why that is the actual
  // sanitisation guarantee, not a markdown-then-strip pass.
  function pre(text) {
    var p = document.createElement('pre');
    p.textContent = text;
    return p;
  }

  function setStatus(text) {
    document.getElementById('status-line').textContent = text;
  }

  function activateCopyButtons() {
    document.querySelectorAll('[data-copy-target]').forEach(function (button) {
      button.addEventListener('click', async function () {
        var target = document.getElementById(button.getAttribute('data-copy-target'));
        if (!target) return;
        try {
          await navigator.clipboard.writeText(target.textContent);
          var prior = button.textContent;
          button.textContent = 'Copied';
          setTimeout(function () { button.textContent = prior; }, 1200);
        } catch (err) {
          alert('copy failed: ' + err.message);
        }
      });
    });
  }

  async function api(path, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    if (opts.method && opts.method !== 'GET') {
      headers['content-type'] = 'application/json';
      if (csrfToken) headers['x-agentflock-csrf'] = csrfToken;
    }
    var res = await fetch(path, Object.assign({ credentials: 'same-origin' }, opts, { headers: headers }));
    var body = await res.json().catch(function () { return null; });
    if (!res.ok || !body || body.ok === false) {
      throw new Error((body && body.error) || ('request failed: ' + res.status));
    }
    return body;
  }

  async function exchangeBootstrapToken(token) {
    var body = await api('/api/session/exchange', { method: 'POST', body: JSON.stringify({ token: token }) });
    csrfToken = body.csrfToken;
  }

  // Review finding ("...hides durable runs whenever the daemon is
  // stopped"): runs/stages/turns are DURABLE journal state -- readable
  // (and worth showing) whether or not a daemon currently owns this
  async function renderFlock(container, summary) {
    var box = el('div', { class: 'group' }, [
      el('h2', null, ['flock: ' + summary.name]),
      el('span', { class: 'chip ' + (summary.running ? 'running' : 'stopped') }, [summary.running ? 'coordinator running' : 'coordinator stopped']),
      el('span', { class: 'chip mode' }, ['groups: ' + summary.groups.join(', ')]),
    ]);
    container.appendChild(box);
    if (summary.running) {
      var runInput = el('input', { placeholder: 'parent run id (for example release-42)' });
      var startButton = el('button', {
        onclick: async function () {
          var runId = runInput.value || ('flock-' + Date.now());
          try {
            await api('/api/flocks/' + encodeURIComponent(summary.name) + '/start', {
              method: 'POST',
              body: JSON.stringify({ runId: runId }),
            });
            await refreshFromDurableState();
          } catch (err) {
            alert('start flock failed: ' + err.message);
          }
        },
      }, ['Launch flock']);
      box.appendChild(el('div', { class: 'state-note' }, [runInput, startButton]));
    } else {
      box.appendChild(el('div', { class: 'state-note' }, ['start agentflock up to launch or reconcile this flock; durable history remains visible']));
    }

    var runs = (await api('/api/flocks/' + encodeURIComponent(summary.name) + '/runs')).runIds;
    for (let i = 0; i < runs.length; i++) {
      let view = (await api('/api/flocks/' + encodeURIComponent(summary.name) + '/runs/' + encodeURIComponent(runs[i]))).run;
      var runBox = el('div', null, [
        el('h3', null, ['parent run: ' + runs[i]]),
        el('span', { class: 'chip mode' }, ['aggregate: ' + view.lifecycle.status]),
      ]);
      view.children.forEach(function (child) {
        runBox.appendChild(el('div', { class: 'state-note' }, [
          child.groupName + ' → ' + child.childRunId + ' · dispatch: ' + child.dispatchStatus + ' · outcome: ' + (child.runStatus || 'not observed') +
            (child.terminalReason ? ' · ' + child.terminalReason : ''),
        ]));
      });
      if (summary.running && view.lifecycle.status === 'unknown_outcome') {
        runBox.appendChild(el('button', {
          onclick: async function () {
            try {
              await api('/api/flocks/' + encodeURIComponent(summary.name) + '/reconcile', {
                method: 'POST',
                body: JSON.stringify({ runId: view.lifecycle.runId }),
              });
              await refreshFromDurableState();
            } catch (err) {
              alert('reconcile failed: ' + err.message);
            }
          },
        }, ['Reconcile durable child state']));
      }
      if (view.events.length) runBox.appendChild(pre(JSON.stringify(view.events, null, 2)));
      box.appendChild(runBox);
    }
  }

  // group. Only the WRITE controls (approve/reject/steer/cadence/
  // interrupt) genuinely require a live daemon to have anywhere to go --
  // those alone are hidden when "summary.running" is false, with a note
  // explaining why, rather than the whole run history disappearing.
  async function renderGroup(container, summary) {
    var box = el('div', { class: 'group' }, [
      el('h2', null, [summary.name]),
      el('span', { class: 'chip ' + (summary.running ? 'running' : 'stopped') }, [summary.running ? 'running' : 'stopped']),
      el('span', { class: 'chip mode' }, ['mode: ' + summary.coordinatorMode]),
      el('span', { class: 'chip mode' }, ['cadence: ' + summary.cadence]),
    ]);
    container.appendChild(box);
    if (!summary.running) {
      box.appendChild(el('div', { class: 'state-note' }, ['not running here -- showing durable history only; controls need a live daemon']));
    }

    var agentsRes = await api('/api/groups/' + encodeURIComponent(summary.name) + '/agents');
    var agentsByRole = {};
    agentsRes.agents.forEach(function (a) {
      if (a.role) agentsByRole[a.role] = a;
    });

    var runsRes = await api('/api/groups/' + encodeURIComponent(summary.name) + '/runs');
    if (!runsRes.runIds.length) {
      box.appendChild(el('div', { class: 'state-note' }, ['no runs recorded yet']));
      return;
    }
    for (var i = 0; i < runsRes.runIds.length; i++) {
      await renderRun(box, summary.name, runsRes.runIds[i], summary.running, agentsByRole);
    }
  }

  async function renderRun(container, groupName, runId, running, agentsByRole) {
    var run = (await api('/api/groups/' + encodeURIComponent(groupName) + '/runs/' + encodeURIComponent(runId))).run;
    var terminal = ['completed', 'failed', 'aborted'].indexOf(run.lifecycle.status) !== -1;
    var runBox = el('div', null, [
      el('h3', null, ['run: ' + runId]),
      el('span', { class: 'chip mode' }, ['outcome: ' + run.lifecycle.status]),
      el('div', { class: 'state-note' }, [
        'cadence: ' + run.cadence +
          (run.modeOverride ? ' · mode override: ' + run.modeOverride : '') +
          ' · attempts: ' + run.attempts.length +
          (run.lifecycle.abortRequested ? ' · abort requested' : '')
      ]),
    ]);
    container.appendChild(runBox);

    if (running && !terminal) {
      runBox.appendChild(renderCadenceControl(groupName, runId, run.cadence));
      runBox.appendChild(renderSteerControl(groupName, runId, run.stages));
      runBox.appendChild(renderInterruptControls(groupName, agentsByRole));
      runBox.appendChild(el('button', {
        onclick: async function () {
          if (!confirm('Abort this run? AgentFlock will durably stop scheduling new work for it.')) return;
          try {
            await api('/api/groups/' + encodeURIComponent(groupName) + '/abort-run', {
              method: 'POST',
              body: JSON.stringify({ runId: runId, reason: 'aborted from web UI' }),
            });
            location.reload();
          } catch (err) {
            alert('abort failed: ' + err.message);
          }
        },
      }, ['Abort run']));
    }

    if (run.lifecycleEvents.length) {
      runBox.appendChild(pre(JSON.stringify(run.lifecycleEvents, null, 2)));
    }

    run.stages.forEach(function (stage) {
      renderStage(runBox, groupName, runId, stage, running);
    });
  }

  // Review finding ("...cadence switching, temporary turn-level
  // micromanagement..."): a plain select + an optional
  // "until stage completes" field for a TEMPORARY escalation
  // (revertAtStageId) -- mirrors control.cadence's own
  // milestone/round/turn levels exactly.
  function renderCadenceControl(groupName, runId, currentCadence) {
    var select = document.createElement('select');
    ['milestone', 'round', 'turn'].forEach(function (c) {
      var opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      if (c === currentCadence) opt.selected = true;
      select.appendChild(opt);
    });
    var revertInput = el('input', { placeholder: 'revert-at stage id (optional, for a temporary change)' });
    var button = el('button', {
      onclick: async function () {
        try {
          await api('/api/groups/' + encodeURIComponent(groupName) + '/cadence', {
            method: 'POST',
            body: JSON.stringify({ runId: runId, cadence: select.value, revertAtStageId: revertInput.value || undefined }),
          });
          location.reload();
        } catch (err) {
          alert('set cadence failed: ' + err.message);
        }
      },
    }, ['Set cadence']);
    return el('div', { class: 'state-note' }, [select, revertInput, button]);
  }

  // Review finding ("...steer-both..."): injects a note into BOTH
  // agents' next prompts for a chosen stage, independent of any
  // coordinator verdict.
  function renderSteerControl(groupName, runId, stages) {
    var stageSelect = document.createElement('select');
    stages.forEach(function (s) {
      var opt = document.createElement('option');
      opt.value = s.stageId;
      opt.textContent = s.stageId;
      stageSelect.appendChild(opt);
    });
    var noteInput = el('input', { placeholder: 'steer note for both agents’ next turn' });
    var button = el('button', {
      onclick: async function () {
        if (!noteInput.value) return;
        try {
          await api('/api/groups/' + encodeURIComponent(groupName) + '/steer', {
            method: 'POST',
            body: JSON.stringify({ runId: runId, stageId: stageSelect.value, note: noteInput.value }),
          });
          location.reload();
        } catch (err) {
          alert('steer failed: ' + err.message);
        }
      },
    }, ['Steer both agents']);
    return el('div', { class: 'state-note' }, [stageSelect, noteInput, button]);
  }

  // Review finding ("...cancel-turn, and kill controls..."): per-role
  // buttons targeting the durable agent registry's own agentId --
  // 'steer' is deliberately NOT offered here (it has no runtime call to
  // make; see renderSteerControl above).
  function renderInterruptControls(groupName, agentsByRole) {
    var box = el('div', { class: 'state-note' });
    ['builder', 'reviewer'].forEach(function (role) {
      var agent = agentsByRole[role];
      if (!agent) return;
      ['cancel-turn', 'kill'].forEach(function (tier) {
        box.appendChild(el('button', {
          onclick: async function () {
            if (tier === 'kill' && !confirm('SIGKILL the ' + role + ' agent’s pane? This cannot be undone.')) return;
            try {
              await api('/api/groups/' + encodeURIComponent(groupName) + '/interrupt', {
                method: 'POST',
                body: JSON.stringify({ agentId: agent.agentId, tier: tier }),
              });
              alert(role + ' ' + tier + ' sent.');
            } catch (err) {
              alert(tier + ' failed: ' + err.message);
            }
          },
        }, [role + ': ' + tier]));
      });
    });
    return box;
  }

  function renderStage(container, groupName, runId, stage, running) {
    var box = el('div', { class: 'stage' }, [el('strong', null, ['stage ' + stage.stageId])]);
    container.appendChild(box);

    stage.turns.forEach(function (turn) {
      var turnBox = el('div', { class: 'turn' }, [
        el('div', { class: 'role' }, [turn.role + ' · ' + turn.turnId + ' · ' + turn.status + ' (reported state, not proof)']),
        pre(turn.prompt),
      ]);
      if (turn.output != null) turnBox.appendChild(pre(turn.output));
      box.appendChild(turnBox);
    });

    if (stage.pendingApproval && running) {
      var gate = stage.pendingApproval;
      var pendingBox = el('div', { class: 'pending' }, [
        el('div', null, ['pending approval: ' + gate.gateKind + ' · signature ' + gate.signature]),
        pre(JSON.stringify(gate.detail, null, 2)),
      ]);
      var approveBtn = el('button', {
        onclick: async function () {
          try {
            await api('/api/groups/' + encodeURIComponent(groupName) + '/approve', {
              method: 'POST',
              body: JSON.stringify({ runId: runId, signature: gate.signature }),
            });
            location.reload();
          } catch (err) {
            alert('approve failed: ' + err.message);
          }
        },
      }, ['Approve']);
      // Review finding ("...edited prompt approval..."): only meaningful
      // for a 'turn' gate (the only kind whose detail carries a task
      // body at all) -- pre-filled with the CURRENT default task body so
      // editing means "change this," not "start from scratch."
      var editBtn = gate.gateKind === 'turn' ? el('button', {
        onclick: async function () {
          var edited = prompt('Edit the task body, then approve:', (gate.detail && gate.detail.taskBody) || '');
          if (edited == null) return;
          try {
            await api('/api/groups/' + encodeURIComponent(groupName) + '/edit-and-approve', {
              method: 'POST',
              body: JSON.stringify({ runId: runId, signature: gate.signature, editedTaskBody: edited }),
            });
            location.reload();
          } catch (err) {
            alert('edit-and-approve failed: ' + err.message);
          }
        },
      }, ['Edit & approve']) : null;
      // Completion-plan finding ("do not show reject verdict for a turn,
      // round, or milestone gate where that operation is invalid"):
      // Orchestrator.rejectVerdict only accepts a 'verdict'-kind gate
      // (checked structurally, not just documented) -- the button is
      // simply never rendered for the other three gate kinds, rather
      // than being shown and failing with a server-side error.
      var rejectBtn = gate.gateKind === 'verdict' ? el('button', {
        onclick: async function () {
          var reason = prompt('Reason for rejecting this verdict:');
          if (!reason) return;
          try {
            await api('/api/groups/' + encodeURIComponent(groupName) + '/reject-verdict', {
              method: 'POST',
              body: JSON.stringify({ runId: runId, signature: gate.signature, reason: reason }),
            });
            location.reload();
          } catch (err) {
            alert('reject failed: ' + err.message);
          }
        },
      }, ['Reject']) : null;
      pendingBox.appendChild(approveBtn);
      if (editBtn) pendingBox.appendChild(editBtn);
      if (rejectBtn) pendingBox.appendChild(rejectBtn);
      box.appendChild(pendingBox);
    }
  }

  async function renderApp() {
    var app = document.getElementById('app');
    app.textContent = '';
    var flocks = (await api('/api/flocks')).flocks;
    for (var f = 0; f < flocks.length; f++) {
      await renderFlock(app, flocks[f]);
    }
    var groups = (await api('/api/groups')).groups;
    var configured = document.getElementById('configured-example');
    if (groups.length) {
      var first = groups[0].name;
      configured.textContent = 'Configured now: ' + groups.map(function (g) { return g.name; }).join(', ') + '. Start the first group with: agentflock run ' + first;
    } else {
      configured.textContent = 'No groups are configured yet. Copy the minimal example from the README into .agentflock/config.yaml first.';
    }
    if (!groups.length && !flocks.length) {
      app.appendChild(el('div', { class: 'state-note' }, ['no groups or flocks configured']));
      return;
    }
    for (var i = 0; i < groups.length; i++) {
      await renderGroup(app, groups[i]);
    }
  }

  var refreshInFlight = false;
  async function refreshFromDurableState() {
    if (refreshInFlight || document.hidden) return;
    var tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    refreshInFlight = true;
    try {
      await renderApp();
      setStatus('connected · live');
    } catch (err) {
      setStatus('live refresh failed: ' + err.message);
    } finally {
      refreshInFlight = false;
    }
  }

  async function boot() {
    activateCopyButtons();
    var hash = location.hash;
    if (hash.indexOf('#token=') === 0) {
      var token = hash.slice('#token='.length);
      try {
        await exchangeBootstrapToken(token);
        // Clear the fragment from the visible URL/history immediately
        // after a successful exchange (plan §3.6) -- the token itself is
        // now single-use-consumed server-side regardless, but it should
        // also stop being visible in the address bar.
        history.replaceState(null, '', location.pathname + location.search);
      } catch (err) {
        setStatus('bootstrap failed: ' + err.message + ' -- run "agentflock up" again for a fresh link');
        return;
      }
    } else {
      // No fragment token -- try an authenticated read to see if an
      // existing session cookie (e.g. a page refresh) is still valid.
      try {
        await api('/api/groups');
      } catch (err) {
        setStatus('no valid session -- run "agentflock up" for a fresh link');
        return;
      }
    }
    setStatus('connected');
    await renderApp();
    // The page is a projection of durable journal state, not an in-memory
    // control-plane cache. Polling is deliberately simple and reconnects
    // naturally after daemon/browser sleep. Avoid rerendering while a
    // human is typing into a control so live refresh never steals an edit.
    setInterval(refreshFromDurableState, 1500);
  }

  boot();
})();
</script>
</body>
</html>
`;
}
