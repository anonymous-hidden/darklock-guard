(function(){
  'use strict';

  function resolveGuildId(){
    const params = new URLSearchParams(window.location.search);
    const candidates = [
      params.get('guildId'),
      params.get('guild'),
      window.selectedGuildId
    ];

    try {
      candidates.push(
        localStorage.getItem('selectedGuildId'),
        localStorage.getItem('selectedGuild')
      );
    } catch (e) {
      // Storage can be unavailable in privacy-restricted browser contexts.
    }

    const guildId = candidates.find(value => typeof value === 'string' && value.trim());
    return guildId ? guildId.trim() : null;
  }

  async function apiFetch(url, opts = {}){
    const headers = { ...(opts.headers || {}) };
    if (opts.body != null && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    let res;
    try {
      res = await fetch(url, { credentials: 'include', ...opts, headers });
    } catch (error) {
      throw new Error(`Network request failed: ${error.message}`);
    }

    let data = null;
    try {
      data = await res.json();
    } catch (error) {
      if (res.ok) throw new Error('The server returned an invalid response');
    }

    if (!res.ok || data?.success === false || data?.ok === false || data?.error) {
      throw new Error(data?.error || data?.message || `Request failed (${res.status})`);
    }

    return data;
  }

  async function init(){
    const guildId = resolveGuildId();
    const area = document.getElementById('permissions-area');
    const saveBtn = document.getElementById('saveBtn');
    const searchInput = document.getElementById('commandSearch');
    const showLegacyToggle = document.getElementById('showLegacyCommands');
    const hiddenLegacyHint = document.getElementById('hiddenLegacyHint');

    function showError(message){
      const error = document.createElement('div');
      error.className = 'error';
      error.setAttribute('role', 'alert');
      error.textContent = message;
      area.replaceChildren(error);
    }

    saveBtn.disabled = true;

    if (!guildId) {
      showError('Select a server first, or open this page with ?guildId= or ?guild=.');
      return;
    }

    area.innerHTML = '<div id="loading">Loading commands and roles…</div>';
    area.setAttribute('aria-busy', 'true');

    let cmdRes;
    let rolesRes;
    let permRes;
    try {
      [cmdRes, rolesRes, permRes] = await Promise.all([
        apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/commands`),
        apiFetch('/api/roles?guildId=' + encodeURIComponent(guildId)),
        apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/permissions`)
      ]);

      if (!Array.isArray(cmdRes?.commands)) throw new Error('Commands response is unavailable');
      if (!Array.isArray(rolesRes?.roles)) throw new Error('Roles response is unavailable');
      if (!Array.isArray(permRes?.entries)) throw new Error('Permissions response is unavailable');
    } catch (error) {
      showError(`Failed to load command permissions: ${error.message}`);
      return;
    } finally {
      area.removeAttribute('aria-busy');
    }

    const commands = cmdRes.commands;
    const roles = rolesRes.roles;
    const entries = permRes.entries;

    // Build quick lookup for existing permissions
    const permMap = {};
    entries.forEach(e => {
      permMap[`${e.scope}:${e.name}`] = e.roles || [];
    });

    const selectedRolesByCommand = new Map();
    commands.forEach(cmd => {
      const key = `command:${cmd.name}`;
      selectedRolesByCommand.set(cmd.name, new Set((permMap[key] || []).map(String)));
    });

    function commandMatchesSearch(cmd, query) {
      if (!query) return true;
      const haystack = [
        cmd.name,
        cmd.description || '',
        ...(Array.isArray(cmd.aliases) ? cmd.aliases : []),
        cmd.movedTo || ''
      ].join(' ').toLowerCase();
      return haystack.includes(query);
    }

    function renderCommands() {
      const query = (searchInput?.value || '').trim().toLowerCase();
      const showLegacy = !!showLegacyToggle?.checked;

      const hiddenLegacyMatches = commands.filter(cmd => {
        return !!cmd.legacy && !showLegacy && commandMatchesSearch(cmd, query);
      }).length;

      if (hiddenLegacyHint) {
        if (hiddenLegacyMatches > 0 && query) {
          hiddenLegacyHint.textContent = `Some matching legacy commands are hidden. Enable Show legacy commands to view them. (${hiddenLegacyMatches})`;
          hiddenLegacyHint.style.display = 'block';
        } else {
          hiddenLegacyHint.style.display = 'none';
        }
      }

      const visibleCommands = commands.filter(cmd => {
        if (!commandMatchesSearch(cmd, query)) return false;
        if (!cmd.legacy) return true;
        return showLegacy;
      });

      const table = document.createElement('div');
      table.className = 'permissions-table';

      visibleCommands.forEach((cmd, commandIndex) => {
        const row = document.createElement('div');
        row.className = 'permission-row';
        if (cmd.legacy) row.classList.add('permission-row-legacy');

        const label = document.createElement('div');
        label.className = 'permission-label';
        label.id = `permission-label-${commandIndex}`;

        const name = document.createElement('strong');
        name.textContent = cmd.name;
        label.appendChild(name);

        if (cmd.legacy) {
          const badge = document.createElement('span');
          badge.className = 'legacy-badge';
          badge.textContent = 'Legacy';
          name.append(' ', badge);
        }

        const description = document.createElement('div');
        description.className = 'muted';
        description.textContent = cmd.description || '';
        label.appendChild(description);

        if (cmd.legacy) {
          const legacyMeta = document.createElement('div');
          legacyMeta.className = 'legacy-meta';
          legacyMeta.textContent = cmd.movedTo ? `Moved to ${cmd.movedTo}` : 'Legacy command alias';
          label.appendChild(legacyMeta);
        }

        const controls = document.createElement('div');
        controls.className = 'permission-controls';
        controls.setAttribute('role', 'group');
        controls.setAttribute('aria-labelledby', label.id);

        const selected = selectedRolesByCommand.get(cmd.name) || new Set();

        roles.forEach((r, roleIndex) => {
          const roleId = String(r.id);
          const id = `permission-${commandIndex}-role-${roleIndex}`;
          const wrapper = document.createElement('label');
          wrapper.className = 'permission-role';

          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.id = id;
          cb.dataset.roleId = roleId;
          cb.dataset.command = cmd.name;
          cb.checked = selected.has(roleId);
          cb.addEventListener('change', () => {
            const current = selectedRolesByCommand.get(cmd.name) || new Set();
            if (cb.checked) current.add(roleId);
            else current.delete(roleId);
            selectedRolesByCommand.set(cmd.name, current);
          });

          const span = document.createElement('span');
          span.textContent = r.name || roleId;

          wrapper.appendChild(cb);
          wrapper.appendChild(span);
          controls.appendChild(wrapper);
        });

        row.appendChild(label);
        row.appendChild(controls);
        table.appendChild(row);
      });

      if (!visibleCommands.length) {
        const empty = document.createElement('div');
        empty.className = 'permissions-empty';
        empty.textContent = 'No commands match the current filters.';
        table.appendChild(empty);
      }

      area.innerHTML = '';
      area.appendChild(table);
    }

    renderCommands();

    if (searchInput) {
      searchInput.addEventListener('input', renderCommands);
    }
    if (showLegacyToggle) {
      showLegacyToggle.addEventListener('change', renderCommands);
    }

    saveBtn.disabled = false;

    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      saveBtn.setAttribute('aria-busy', 'true');

      // Build payload group by command
      const payloads = commands.map(cmd => ({
        scope: 'command',
        name: cmd.name,
        roleIds: Array.from(selectedRolesByCommand.get(cmd.name) || [])
      }));

      try {
        for (const p of payloads) {
          await apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/permissions`, {
            method: 'POST',
            body: JSON.stringify({ ...p, changedBy: 'dashboard' })
          });
        }
        alert('Permissions saved');
      } catch (e) {
        alert(`Failed to save permissions: ${e.message}`);
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Permissions';
        saveBtn.removeAttribute('aria-busy');
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
