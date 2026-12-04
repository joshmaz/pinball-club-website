(function () {
  'use strict';

  var labels = {
    pending: 'Awaiting classification', message: 'Message', reply: 'Part of a conversation',
    auto_reply: 'Automatic reply', bounce: 'Bounce notice',
    suspected_spam: 'Suspected spam', unknown: 'Unclassified'
  };
  var mailboxNames = { info: 'Info', support: 'Support', webmaster: 'Webmaster' };
  var attentionOnly = true;
  var loading = false;
  var settingsLoaded = false;
  var cursor = null;

  function element(parent, tag, text, className) {
    var node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    parent.appendChild(node);
    return node;
  }

  function button(parent, label, action) {
    var control = element(parent, 'button', label, 'btn btn-secondary');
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

  function renderReplyLinks(dialog, recipients) {
    var mailboxes = Array.from(new Set(recipients.map(mailboxKey).filter(Boolean)));
    if (!mailboxes.length) {
      element(dialog, 'p', 'To reply, find the receiving mailbox in Resend.');
      return;
    }
    element(dialog, 'p', 'To reply, open the mailbox in Resend.');
    var links = element(dialog, 'ul', null, 'club-inbox-mailbox-links');
    mailboxes.forEach(function (key) {
      var link = element(element(links, 'li'), 'a', 'Open ' + mailboxNames[key] + ' in Resend');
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
    renderReplyLinks(dialog, mail.recipients);
    button(dialog, 'Close', function () { dialog.close(); }).autofocus = true;
    dialog.addEventListener('close', function () { dialog.remove(); }, { once: true });
    dialog.showModal();
    try {
      var result = await request('inbound_preview', { id: mail.id });
      body.textContent = result.text || 'No plain-text preview is available.';
    } catch (error) {
      body.textContent = error.message;
    }
  }

  function renderMail(list, mail, status) {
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
    button(details, 'Preview', function () { void preview(mail); })
      .setAttribute('aria-label', 'Preview message: ' + subject);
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
      var toolbar = element(content, 'div', null, 'club-inbox-toolbar');
      var count = element(toolbar, 'strong', 'Needs attention', 'club-inbox-count');
      count.id = 'club-inbox-count';
      count.tabIndex = -1;
      var controls = element(toolbar, 'div', null, 'club-inbox-controls');
      [['Needs attention', true], ['All mail', false]].forEach(function (filter) {
        var control = button(controls, filter[0], function () {
          if (loading || attentionOnly === filter[1]) return;
          attentionOnly = filter[1];
          void loadPage(false, '', true);
        });
        control.setAttribute('aria-pressed', String(attentionOnly === filter[1]));
      });
      button(controls, 'Refresh', function () { void loadPage(false, 'Inbox refreshed.', true); });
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
      var page = await request('inbound_list', { attention: attentionOnly, before: append ? cursor : null });
      counter.textContent = page.attention + (page.attention === 1 ? ' needs attention' : ' need attention');
      page.rows.forEach(function (mail) { renderMail(list, mail, status); });
      status.textContent = success || '';
      if (!append && !page.rows.length) {
        element(list, 'li', attentionOnly ? 'You’re all caught up.' : 'No incoming mail yet.', 'club-inbox-empty');
      }
      cursor = page.more ? page.rows[page.rows.length - 1].id : null;
      pagination.replaceChildren();
      if (cursor) button(pagination, 'Load older mail', function () { void loadPage(true); });
      if (append || moveFocus) counter.focus();
    } catch (error) {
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

  window.SNHClubInbox = {
    load: function () {
      var settings = document.getElementById('club-inbox-settings');
      settings.ontoggle = function () { if (settings.open) void loadSettings(); };
      if (settings.open) void loadSettings();
      return loadPage(false);
    }
  };
})();
