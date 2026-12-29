(function () {
  'use strict';

  var labels = {
    pending: 'Awaiting classification', message: 'Message', reply: 'Part of a conversation',
    auto_reply: 'Automatic reply', bounce: 'Bounce notice',
    suspected_spam: 'Suspected spam', unknown: 'Unclassified'
  };
  var mailboxNames = { info: 'Info', support: 'Support', webmaster: 'Webmaster' };
  var mailFilter = 'attention';
  var loading = false;
  var settingsLoaded = false;
  var cursor = null;
  var cursorAddress = '';

  function element(parent, tag, text, className) {
    var node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    parent.appendChild(node);
    return node;
  }

  function button(parent, label, action, className) {
    var control = element(parent, 'button', label, className || 'btn btn-secondary');
    control.type = 'button';
    control.addEventListener('click', action);
    return control;
  }

  async function request(action, fields) {
    var response = await window.snhSupabase.functions.invoke('operations', {
      body: Object.assign({ action: action }, fields)
    });
    if (response.error && response.error.context instanceof Response) {
      var errorBody = await response.error.context.json().catch(function () { return null; });
      if (errorBody && errorBody.error) throw new Error(errorBody.error);
    }
    if (response.data && response.data.error) throw new Error(response.data.error);
    if (response.error || !response.data) throw new Error('Club Inbox is unavailable. Please try again.');
    return response.data;
  }

  function date(value) {
    return new Date(value).toLocaleString();
  }

  function mailboxKey(recipient) {
    var address = (recipient.match(/<([^<>]+)>\s*$/) || [recipient]).pop().trim().toLowerCase();
    var match = /^(info|support|webmaster)@snhpinballclub\.com$/.exec(address);
    return match && match[1];
  }

  function openMailbox(parent, address) {
    var key = mailboxKey(address);
    if (!key) return;
    var link = element(parent, 'a', 'Open in Resend ↗');
    link.href = 'https://resend.com/inboxes/' + key + '@snhpinballclub.com';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', 'Open in Resend (' + mailboxNames[key] + ' mailbox)');
  }

  function renderReplyLinks(dialog, recipients) {
    var mailboxes = Array.from(new Set(recipients.map(mailboxKey).filter(Boolean)));
    if (!mailboxes.length) {
      element(dialog, 'p', 'To reply, find the receiving mailbox in Resend.');
      return;
    }
    var links = element(dialog, 'ul', null, 'club-inbox-mailbox-links');
    mailboxes.forEach(function (key) {
      var link = element(element(links, 'li'), 'a', 'Open ' + mailboxNames[key] + ' in Resend to reply');
      link.href = 'https://resend.com/inboxes/' + key + '@snhpinballclub.com';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    });
  }

  async function preview(mail) {
    var dialog = element(document.body, 'dialog', null, 'club-inbox-preview');
    var title = element(dialog, 'h2', mail.subject || '(No subject)');
    title.id = 'club-inbox-preview-title';
    dialog.setAttribute('aria-labelledby', title.id);
    element(dialog, 'p', 'From ' + mail.sender);
    element(dialog, 'p', 'To ' + mail.recipients.join(', '));
    element(dialog, 'p', date(mail.received_at));
    var body = element(dialog, 'pre', 'Loading preview…');
    body.setAttribute('aria-live', 'polite');
    renderReplyLinks(dialog, mail.direction === 'outbound' ? [mail.sender] : mail.recipients);
    button(dialog, 'Close', function () { dialog.close(); }).autofocus = true;
    dialog.addEventListener('close', function () { dialog.remove(); }, { once: true });
    dialog.showModal();
    try {
      var result = await request('inbound_preview', { id: mail.id, previewRef: mail.previewRef, threads: true });
      body.textContent = result.text || 'No plain-text preview is available.';
    } catch (error) {
      body.textContent = error.message;
    }
  }

  function forward(mail) {
    var dialog = element(document.body, 'dialog', null, 'club-inbox-preview');
    var title = element(dialog, 'h2', 'Forward unassigned message');
    title.id = 'club-inbox-forward-title';
    dialog.setAttribute('aria-labelledby', title.id);
    element(dialog, 'p', mail.subject || '(No subject)');
    var form = element(dialog, 'form');
    var destination = field(form, 'External destination email', 'email');
    destination.required = true;
    destination.autofocus = true;
    var confirmation = field(form, 'I confirm this destination', 'checkbox');
    confirmation.required = true;
    var status = element(form, 'p');
    status.setAttribute('role', 'status');
    var submit = element(form, 'button', 'Forward message', 'btn btn-primary');
    submit.type = 'submit';
    var cancel = button(form, 'Cancel', function () { dialog.close(); });
    dialog.addEventListener('cancel', function (event) {
      if (submit.disabled) event.preventDefault();
    });
    dialog.addEventListener('close', function () { dialog.remove(); }, { once: true });
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      submit.disabled = cancel.disabled = destination.disabled = confirmation.disabled = true;
      status.textContent = 'Forwarding…';
      try {
        var result = await request('inbound_forward_unassigned', {
          id: mail.id, destination: destination.value.trim(), confirmed: confirmation.checked
        });
        dialog.close();
        await loadPage(false, result.fixture ? 'Synthetic forward recorded.' : 'Resend accepted the forward.', true);
      } catch (error) {
        status.textContent = error.message;
        submit.disabled = cancel.disabled = destination.disabled = confirmation.disabled = false;
      }
    });
    dialog.showModal();
  }

  function threadSummary(thread) {
    var inbound = thread.history.filter(function (mail) { return mail.direction === 'inbound'; });
    var last = inbound[inbound.length - 1] || thread.history[thread.history.length - 1];
    var state = { archive: 'Archived', trash: 'Deleted', spam: 'Spam' }[thread.folder] ||
      (!inbound.length ? 'Sent' : thread.attention ? 'Needs attention' : thread.replied ? 'Responded' : 'Reviewed');
    return {
      subject: last.subject || '(No subject)',
      correspondent: inbound.length ? last.sender || 'Message unavailable' :
        last.recipients && last.recipients.length ? 'To ' + last.recipients.join(', ') : 'Sent from ' + thread.address,
      status: state + (thread.stale ? ' · Last known status' : '')
    };
  }

  function renderHistory(history, thread, openPreview) {
    history.className = 'club-inbox-history';
    element(history, 'summary', thread.history.length === 1 ? '1 message' : thread.history.length + ' messages');
    thread.history.forEach(function (mail) {
      var line = element(history, 'p');
      var label = mail.direction === 'inbound' ? 'Received' : mail.replied ? 'Reply sent' : 'Sent';
      element(line, 'strong', label);
      element(line, 'span', '· ' + date(mail.received_at));
      if (!mail.id && !mail.previewRef) return;
      element(line, 'span', '·').setAttribute('aria-hidden', 'true');
      var control = button(line, 'Preview', function () {
        void openPreview(Object.assign({}, mail, { recipients: mail.recipients || [thread.address] }));
      }, 'mail-preview-link');
      control.setAttribute('aria-label', 'Preview ' + label + ' · ' + date(mail.received_at));
      control.setAttribute('aria-haspopup', 'dialog');
    });
  }

  function renderThread(list, thread) {
    var row = element(list, 'li', null, 'club-inbox-mail');
    var summary = element(row, 'div');
    var info = threadSummary(thread);
    element(summary, 'p', info.subject, 'club-inbox-subject');
    element(summary, 'p', info.correspondent, 'club-inbox-sender');
    var line = element(summary, 'p', mailboxNames[mailboxKey(thread.address)] + ' · ' + info.status + ' · ', 'club-inbox-recipient');
    openMailbox(line, thread.address);
    var time = thread.history[thread.history.length - 1].received_at;
    element(row, 'time', date(time), 'club-inbox-recipient').dateTime = time;
    renderHistory(element(row, 'details'), thread, preview);
  }

  function renderSync(page, status) {
    var nav = document.querySelector('.club-inbox-mailboxes');
    nav.querySelectorAll('.club-inbox-sync').forEach(function (node) { node.remove(); });
    if (!page.mailboxes) return;
    page.mailboxes.forEach(function (box) {
      var link = nav.querySelector('a[href$="/' + box.address + '"]');
      if (!link) return;
      var count = box.unread == null ? 'Unread unavailable' :
        box.unread + (box.unread === 1 ? ' unread thread' : ' unread threads');
      if (box.stale && box.synced_at) count += ' · stale since ' + date(box.synced_at);
      element(link, 'span', count, 'club-inbox-sync');
    });
    if (page.fixtures) element(nav, 'p', 'Staging sample data', 'club-inbox-sync');
    if (page.canRunFixtures) {
      [false, true].forEach(function (failed) {
        button(nav, failed ? 'Simulate outage' : 'Load sample threads', async function () {
          if (loading) return;
          try {
            await request('inbound_sync_fixture', { failed: failed, threads: true });
            await loadPage(false, failed ? 'Simulated sync failure.' : 'Sample threads loaded.', true);
          } catch (error) { status.textContent = error.message; }
        }, 'btn btn-secondary club-inbox-sync');
      });
    }
  }

  function renderMail(list, mail, status, canForward) {
    var row = element(list, 'li', null, 'club-inbox-mail');
    var summary = element(row, 'div');
    var subject = mail.subject || '(No subject)';
    element(summary, 'p', subject, 'club-inbox-subject');
    element(summary, 'p', mail.sender, 'club-inbox-sender');
    var recipients = mail.recipients.map(function (address) {
      return mailboxNames[mailboxKey(address)] || address;
    });
    element(summary, 'p', recipients.join(', '), 'club-inbox-recipient');

    var details = element(row, 'div', null, 'club-inbox-mail-details');
    var time = element(details, 'time', date(mail.received_at));
    time.dateTime = mail.received_at;
    element(details, 'span', labels[mail.classification] || 'Unclassified', 'club-inbox-label');
    button(details, 'Preview', function () { void preview(mail); }, 'mail-preview-link')
      .setAttribute('aria-label', 'Preview message: ' + subject);
    if (mail.forwarded_at) element(details, 'span', 'Forwarded', 'club-inbox-label');
    else if (canForward) button(details, 'Forward', function () { forward(mail); })
      .setAttribute('aria-label', 'Forward message: ' + subject);
    if (mail.forwarded_at) return;
    if (mail.reviewed_at) {
      element(details, 'span', 'Reviewed', 'club-inbox-reviewed');
      return;
    }
    button(details, 'Mark reviewed', async function (event) {
      var control = event.currentTarget;
      if (loading) return;
      control.disabled = true;
      try {
        await request('inbound_review', { id: mail.id });
        await loadPage(false, 'Message marked reviewed.', true);
      } catch (error) {
        control.disabled = false;
        status.textContent = error.message;
      }
    });
  }

  async function loadPage(append, success, moveFocus) {
    if (loading) return;
    loading = true;
    var content = document.getElementById('club-inbox-content');
    if (!append) {
      content.replaceChildren();
      var toolbar = document.getElementById('club-inbox-toolbar');
      toolbar.replaceChildren();
      var count = element(toolbar, 'strong', 'Needs attention', 'club-inbox-count');
      count.id = 'club-inbox-count';
      count.tabIndex = -1;
      var controls = element(toolbar, 'div', null, 'club-inbox-controls');
      [['Needs attention', 'attention'], ['All mail', 'all'], ['Unassigned', 'unassigned']].forEach(function (filter) {
        var control = button(controls, filter[0], function () {
          if (loading || mailFilter === filter[1]) return;
          mailFilter = filter[1];
          void loadPage(false, '', true);
        });
        control.setAttribute('aria-pressed', String(mailFilter === filter[1]));
      });
      button(controls, 'Refresh', function () { void loadPage(false, 'Inbox refreshed.', true); });
      if (mailFilter === 'attention') {
        element(content, 'p', 'These messages need a reply or a decision. Reading or previewing a message keeps it here.', 'club-inbox-recipient');
      }
      var statusRegion = element(content, 'p', 'Loading mail…', 'club-inbox-status');
      statusRegion.id = 'club-inbox-status';
      statusRegion.setAttribute('role', 'status');
      element(content, 'ul', null, 'club-inbox-list').id = 'club-inbox-list';
      element(content, 'div').id = 'club-inbox-pagination';
    }
    var status = document.getElementById('club-inbox-status');
    var list = document.getElementById('club-inbox-list');
    var pagination = document.getElementById('club-inbox-pagination');
    var counter = document.getElementById('club-inbox-count');
    content.setAttribute('aria-busy', 'true');
    try {
      var page = await request('inbound_list', { threads: true, sentMail: true, beforeAddress: append ? cursorAddress : '', attention: mailFilter === 'attention', unassigned: mailFilter === 'unassigned', before: append ? cursor : null });
      counter.textContent = page.attention + (page.attention === 1 ? ' needs attention' : ' need attention');
      renderSync(page, status);
      page.rows.forEach(function (mail) {
        if (mail.history) renderThread(list, mail);
        else renderMail(list, mail, status, page.canForward);
      });
      var stale = page.mailboxes && page.mailboxes.some(function (box) { return box.stale; });
      status.textContent = (success || '') + (stale ? ' Mailbox sync incomplete. Attention and unread counts may be out of date.' : '');
      if (!append && !page.rows.length) {
        element(list, 'li', { attention: stale ? 'No confirmed pending mail.' : 'You’re all caught up.', all: 'No incoming mail yet.', unassigned: 'No unassigned mail.' }[mailFilter], 'club-inbox-empty');
      }
      var tail = page.more && page.rows[page.rows.length - 1];
      cursor = tail ? tail.cursorTime || tail.id : null;
      cursorAddress = tail ? tail.cursorKey || tail.address || '' : '';
      pagination.replaceChildren();
      if (cursor) button(pagination, 'Load older mail', function () { void loadPage(true); });
      if (append || moveFocus) counter.focus();
    } catch (error) {
      document.querySelectorAll('.club-inbox-mailboxes .club-inbox-sync').forEach(function (node) { node.remove(); });
      counter.textContent = 'Attention unavailable';
      status.textContent = error.message;
    } finally {
      content.setAttribute('aria-busy', 'false');
      loading = false;
    }
  }

  function renderRoute(container, route, settings, status) {
    var row = element(container, 'div', null, 'club-inbox-route');
    var name = mailboxNames[route.address.split('@')[0]] || route.address;
    var label = element(row, settings.editable ? 'label' : 'p', name);
    element(label, 'small', route.address);
    if (!settings.editable) {
      element(row, 'span', route.name || (route.member_id ? 'Recipient unavailable' : 'None'));
      return;
    }
    var select = element(row, 'select');
    select.id = 'club-inbox-route-' + name.toLowerCase();
    label.htmlFor = select.id;
    element(select, 'option', 'None').value = '';
    settings.candidates.forEach(function (member) {
      var label = member.name === member.email ? member.name : member.name + ' (' + member.email + ')';
      element(select, 'option', label).value = member.member_id;
    });
    if (route.member_id && !route.name) {
      var unavailable = element(select, 'option', 'Recipient unavailable');
      unavailable.value = route.member_id;
      unavailable.disabled = true;
    }
    var savedValue = route.member_id || '';
    select.value = savedValue;
    select.addEventListener('change', async function () {
      var nextValue = select.value;
      select.disabled = true;
      status.textContent = 'Saving ' + name + '…';
      try {
        await request('inbound_set_alert_recipient', { address: route.address, member_id: nextValue || null });
        savedValue = nextValue;
        status.textContent = name + ' alert recipient saved.';
      } catch (error) {
        select.value = savedValue;
        status.textContent = error.message;
      } finally {
        select.disabled = false;
      }
    });
  }

  async function loadSettings() {
    if (settingsLoaded) return;
    settingsLoaded = true;
    var panel = document.getElementById('club-inbox-routes');
    panel.replaceChildren();
    var status = element(panel, 'p', 'Loading alert settings…', 'club-inbox-status');
    status.setAttribute('role', 'status');
    try {
      var settings = await request('inbound_alert_settings');
      status.textContent = '';
      var rows = element(panel, 'div');
      settings.routes.forEach(function (route) { renderRoute(rows, route, settings, status); });
    } catch (error) {
      status.textContent = error.message;
      button(panel, 'Try again', function () {
        settingsLoaded = false;
        void loadSettings();
      });
    }
  }

  function field(form, title, type) {
    var label = element(form, 'label', title + ' ');
    var input = element(label, type === 'select' ? 'select' : 'input');
    if (type !== 'select') input.type = type;
    return input;
  }

  function editAlias(directory, data, alias) {
    var form = element(directory, 'form', null, 'club-inbox-route');
    var address = field(form, 'Mailbox name', 'text');
    var domain = '@snhpinballclub.com';
    address.id = 'club-alias-mailbox-name';
    address.setAttribute('aria-describedby', 'club-alias-domain');
    var suffix = element(address.parentNode, 'small', domain + ' is added automatically.');
    suffix.id = 'club-alias-domain';
    address.required = true;
    address.placeholder = 'e.g. board';
    address.maxLength = 64;
    address.pattern = '[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}';
    address.autocomplete = 'off';
    address.spellcheck = false;
    address.value = alias ? alias.address.slice(0, -domain.length) : '';
    address.readOnly = Boolean(alias);
    var external = data.webmaster ? field(form, 'External mailbox', 'checkbox') : null;
    var member = field(form, 'Member', 'select');
    element(member, 'option', 'Choose a member').value = '';
    data.members.forEach(function (candidate) {
      element(member, 'option', candidate.name).value = candidate.id;
    });
    if (alias && alias.member_id && !data.members.some(function (candidate) { return candidate.id === alias.member_id; })) {
      element(member, 'option', 'Ineligible member').value = alias.member_id;
    }
    member.value = alias && alias.member_id || '';
    var destination = data.webmaster ? field(form, 'Destination address', 'email') : null;
    var label = data.webmaster ? field(form, 'Directory label', 'text') : null;
    var enabled = field(form, 'Enabled', 'checkbox');
    enabled.checked = alias ? alias.enabled : true;
    member.required = !external && enabled.checked;
    if (!external) enabled.addEventListener('change', function () { member.required = enabled.checked; });
    if (external) {
      external.checked = Boolean(alias && alias.external);
      label.value = external.checked ? alias.name : '';
      label.maxLength = 80;
      destination.placeholder = external.checked ? 'Leave blank to keep address' : '';
      function updateFields() {
        member.parentNode.hidden = external.checked;
        member.required = !external.checked && enabled.checked;
        destination.parentNode.hidden = label.parentNode.hidden = !external.checked;
        destination.required = external.checked && !(alias && alias.external);
        label.required = external.checked;
      }
      external.addEventListener('change', updateFields);
      enabled.addEventListener('change', updateFields);
      updateFields();
    }
    var actions = element(form, 'div', null, 'club-inbox-alias-actions');
    var status = element(actions, 'p', null, 'club-inbox-alias-status');
    status.setAttribute('role', 'status');
    var save = element(actions, 'button', 'Save alias', 'btn btn-primary');
    save.type = 'submit';
    button(actions, 'Cancel', function () { form.remove(); });
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      save.disabled = true;
      var isExternal = external && external.checked;
      try {
        var saved = await request('alias_save', {
          address: address.value.trim() + domain,
          revision: alias ? alias.revision : null,
          member_id: isExternal ? null : member.value || null,
          destination: isExternal ? destination.value.trim() : null,
          label: isExternal ? label.value : null,
          enabled: enabled.checked
        });
        await loadDirectory(directory, 'Alias saved. ' + routingLabel(saved.status));
      } catch (error) {
        status.textContent = error.message;
        save.disabled = false;
      }
    });
    address.focus();
  }

  function routingLabel(state) {
    return ({
      simulated: 'Enabled in staging only',
      intro_retry: 'Club introduction pending. Verification will start after it sends.',
      notice_retry: 'Forwarding active. Confirmation email will retry.',
      active: 'Forwarding active', disabled: 'No forwarding rule', queued: 'Sync pending',
      pending: 'Waiting for the recipient to verify with Cloudflare',
      ineligible: 'No eligible destination. Forwarding stopped.',
      conflict: 'Rule conflict. Review in Cloudflare.',
      unsafe: 'Catch-all is not Drop. Sync paused.',
      error: 'Sync failed. Retry required.', revocation: 'Previous forwarding may still be active. Retry now.',
      adopt: 'Link existing rule', verify: 'Request verification', remove: 'Remove previous forwarding',
      update: 'Change destination', create: 'Create forwarding rule'
    })[state] || '';
  }

  async function loadDirectory(directory, message) {
    directory.replaceChildren();
    var status = element(directory, 'p', 'Loading Address Directory…');
    status.setAttribute('role', 'status');
    try {
      var data = await request('alias_directory');
      directory.replaceChildren(status);
      status.textContent = message || '';
      if (data.editable && data.live) {
        element(directory, 'p', 'New recipients get an SNHPC introduction before Cloudflare asks them to verify. The club sends a confirmation when forwarding starts. Unmatched addresses are dropped.');
        if (data.checked) element(directory, 'small', 'Last routing check ' + date(data.checked));
        var controls = element(directory, 'div', null, 'club-inbox-alias-actions');
        button(controls, 'Preview sync', async function (event) {
          var preview = event.currentTarget;
          preview.disabled = true;
          try {
            var result = await request('alias_preview');
            var changes = Object.entries(result.routing).filter(function (entry) {
              return !['active', 'disabled'].includes(entry[1]);
            });
            status.textContent = changes.length ? changes.map(function (entry) {
              return entry[0] + ' — ' + routingLabel(entry[1]);
            }).join(' · ') : 'All directory entries match Cloudflare.';
          } catch (error) { status.textContent = error.message; }
          finally { preview.disabled = false; }
        });
        button(controls, 'Sync now', async function (event) {
          if (!window.confirm('Apply the current directory to Cloudflare and request any missing verifications?')) return;
          var sync = event.currentTarget;
          sync.disabled = true;
          try {
            await request('alias_sync');
            await loadDirectory(directory, 'Routing check complete. Review each status below.');
          } catch (error) { status.textContent = error.message; sync.disabled = false; }
        });
      } else if (data.editable) {
        element(directory, 'p', 'Simulation only. Changes here do not affect live forwarding.');
      }
      function showRoute(row, address) {
        if (data.editable && data.routing && (data.live || data.routing[address])) {
          element(row, 'span', ' · ' + (routingLabel(data.routing[address]) || 'Not checked'));
        }
      }
      var entries = element(directory, 'ul');
      data.shared.forEach(function (address) {
        showRoute(element(entries, 'li', address + ' · Shared inbox in Resend'), address);
      });
      data.aliases.forEach(function (alias) {
        var row = element(entries, 'li', alias.address + ' · ' + alias.name);
        showRoute(row, alias.address);
        if (!data.editable || (alias.external && !data.webmaster)) return;
        if (!alias.enabled) element(row, 'span', ' · Disabled');
        button(row, '(edit)', function () {
          var existing = directory.querySelector('form');
          if (existing) existing.remove();
          editAlias(directory, data, alias);
        }, 'club-inbox-alias-edit').setAttribute('aria-label', 'Edit alias ' + alias.address);
        if (alias.external && !alias.enabled) {
          async function change(control, action, fields, success) {
            control.disabled = true;
            try {
              await request(action, Object.assign({ address: alias.address, revision: alias.revision }, fields));
              await loadDirectory(directory, success);
            } catch (error) {
              status.textContent = error.message;
              control.disabled = false;
            }
          }
          button(row, 'Send test', function (event) {
            void change(event.currentTarget, 'alias_test', {}, 'Resend accepted the test. Confirm after the destination receives it.');
          });
          if (alias.tested && !alias.confirmed) button(row, 'Confirm receipt and enable', function (event) {
            if (!window.confirm('Did the test email arrive in the destination mailbox?')) return;
            void change(event.currentTarget, 'alias_save', {
              destination: '', label: alias.name, enabled: true, confirm: true
            }, 'Alias saved. Check forwarding status below.');
          });
        }
      });
      if (data.editable) button(directory, 'Add alias', function () {
        var existing = directory.querySelector('form');
        if (existing) existing.remove();
        editAlias(directory, data);
      });
    } catch (error) {
      status.textContent = error.message;
    }
  }

  window.SNHClubInbox = {
    threadSummary: threadSummary,
    openMailbox: openMailbox,
    renderHistory: renderHistory,
    load: function () {
      var settings = document.getElementById('club-inbox-settings');
      var details = document.getElementById('club-inbox-directory');
      var directory = document.getElementById('club-inbox-directory-content');
      if (details && directory) {
        details.ontoggle = function () { if (details.open) void loadDirectory(directory); };
        if (details.open && !directory.children.length) void loadDirectory(directory);
      }
      settings.ontoggle = function () { if (settings.open) void loadSettings(); };
      if (settings.open) void loadSettings();
      return loadPage(false);
    }
  };
})();
