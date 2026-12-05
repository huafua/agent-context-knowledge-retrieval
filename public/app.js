let cachedSources = [];
let cachedApiKeys = [];
let pendingDeleteId = null;
let pendingDeleteKeyId = null;
let currentRunningId = null;
let currentTab = 'sources';
let revealedKeyIds = new Set();
let lastCreatedKey = '';

// Admin Auth State
let adminUser = null;
let adminToken = localStorage.getItem('admin_token') || '';

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
}

function formatDate(isoStr) {
    if (!isoStr) return '-';
    try {
        const d = new Date(isoStr);
        if (isNaN(d.getTime())) return isoStr;
        const pad = (n) => String(n).padStart(2, '0');
        const year = d.getFullYear();
        const month = pad(d.getMonth() + 1);
        const day = pad(d.getDate());
        const hours = pad(d.getHours());
        const mins = pad(d.getMinutes());
        const secs = pad(d.getSeconds());
        return `${year}-${month}-${day} ${hours}:${mins}:${secs}`;
    } catch {
        return isoStr;
    }
}

function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = `<span>${type === 'error' ? '❌' : type === 'success' ? '✅' : 'ℹ️'}</span> <span>${escapeHtml(message)}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(10px)';
        toast.style.transition = 'all 0.2s';
        setTimeout(() => toast.remove(), 200);
    }, 3200);
}

// Modal management
function openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) {
        modal.classList.add('active');
        document.body.style.overflow = 'hidden';
    }
}

function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) {
        modal.classList.remove('active');
        document.body.style.overflow = '';
    }
}

function handleBackdropClick(event, modalId) {
    if (event.target.id === modalId) {
        if (modalId === 'login-modal' && !adminUser) {
            showToast('請先完成管理員登入以進入系統', 'info');
            return;
        }
        closeModal(modalId);
    }
}

// Close modals on Escape key
window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        document.querySelectorAll('.modal-overlay.active').forEach(modal => {
            if (modal.id === 'login-modal' && !adminUser) return;
            modal.classList.remove('active');
        });
        if (adminUser) {
            document.body.style.overflow = '';
        }
    }
});

// ================= Admin Auth Helpers & UI =================

function getAuthHeaders(additionalHeaders = {}) {
    const headers = { ...additionalHeaders };
    if (adminToken) {
        headers['x-admin-token'] = adminToken;
        headers['Authorization'] = `Bearer ${adminToken}`;
    }
    return headers;
}

function showAuthScreen() {
    const authScreen = document.getElementById('auth-screen');
    const appContent = document.getElementById('app-content');
    if (authScreen) authScreen.style.display = 'flex';
    if (appContent) appContent.style.display = 'none';

    const pwdInput = document.getElementById('login-password');
    if (pwdInput) {
        pwdInput.value = '';
        setTimeout(() => pwdInput.focus(), 150);
    }
}

function showDashboard() {
    const authScreen = document.getElementById('auth-screen');
    const appContent = document.getElementById('app-content');
    const usernameLabel = document.getElementById('admin-username-label');

    if (authScreen) authScreen.style.display = 'none';
    if (appContent) appContent.style.display = 'flex';
    if (usernameLabel && adminUser) {
        usernameLabel.textContent = adminUser.username;
    }
}

async function checkAuthStatus() {
    if (!adminToken) {
        adminUser = null;
        return false;
    }

    try {
        const response = await fetch('/api/auth/me', {
            headers: getAuthHeaders()
        });
        const data = await response.json();
        if (data.authenticated && data.user) {
            adminUser = data.user;
            return true;
        } else {
            adminUser = null;
            adminToken = '';
            localStorage.removeItem('admin_token');
            return false;
        }
    } catch {
        adminUser = null;
        return false;
    }
}

async function handleLoginSubmit(event) {
    if (event && event.preventDefault) event.preventDefault();

    const usernameInput = document.getElementById('login-username');
    const passwordInput = document.getElementById('login-password');
    const submitBtn = document.getElementById('login-submit-btn');

    const username = (usernameInput?.value || '').trim();
    const password = (passwordInput?.value || '');

    if (!username || !password) {
        showToast('請輸入管理員帳號與密碼', 'error');
        return;
    }

    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '驗證中...';
    }

    try {
        const response = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });
        const data = await response.json();

        if (response.ok && data.success) {
            adminToken = data.token;
            adminUser = data.user;
            localStorage.setItem('admin_token', adminToken);
            showToast(`管理員「${adminUser.username}」登入成功！`, 'success');

            // Step 2: reveal dashboard and load data
            showDashboard();
            const initialTab = getInitialTab();
            switchTab(initialTab, false);
            await loadSources();
            await loadApiKeys();
        } else {
            showToast(data.error || '帳號或密碼錯誤', 'error');
            passwordInput?.focus();
        }
    } catch (err) {
        showToast(err.message || '登入連線失敗', 'error');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = '驗證並進入控制台';
        }
    }
}

async function handleLogout() {
    try {
        await fetch('/api/auth/logout', {
            method: 'POST',
            headers: getAuthHeaders()
        });
    } catch {}

    adminUser = null;
    adminToken = '';
    localStorage.removeItem('admin_token');
    cachedSources = [];
    cachedApiKeys = [];

    // Clear tables
    const sourcesTbody = document.getElementById('sources-table-body');
    const keysTbody = document.getElementById('keys-table-body');
    if (sourcesTbody) sourcesTbody.innerHTML = '';
    if (keysTbody) keysTbody.innerHTML = '';

    showToast('已登出管理員帳號', 'info');
    showAuthScreen();
}

// Guard manipulation actions
function requireAdminOrPrompt(actionName) {
    if (!adminUser) {
        showToast(`進行「${actionName}」前請先登入管理員帳號`, 'info');
        showAuthScreen();
        return false;
    }
    return true;
}

// ================= Tab Navigation =================
function getInitialTab() {
    const hash = (window.location.hash || '').replace(/^#/, '').toLowerCase();
    if (hash === 'keys' || hash === 'sources') {
        return hash;
    }
    try {
        const saved = localStorage.getItem('active_tab');
        if (saved === 'keys' || saved === 'sources') {
            return saved;
        }
    } catch {}
    return 'sources';
}

function switchTab(tab, updateHistory = true) {
    if (tab !== 'sources' && tab !== 'keys') tab = 'sources';
    currentTab = tab;

    try {
        localStorage.setItem('active_tab', tab);
    } catch {}

    if (updateHistory) {
        if (window.location.hash !== `#${tab}`) {
            history.replaceState(null, '', `#${tab}`);
        }
    }

    const btnSources = document.getElementById('tab-btn-sources');
    const btnKeys = document.getElementById('tab-btn-keys');
    const viewSources = document.getElementById('tab-view-sources');
    const viewKeys = document.getElementById('tab-view-keys');
    const viewTitle = document.getElementById('view-title');
    const viewDesc = document.getElementById('view-desc');

    if (tab === 'sources') {
        btnSources?.classList.add('active');
        btnKeys?.classList.remove('active');
        if (viewSources) viewSources.style.display = 'block';
        if (viewKeys) viewKeys.style.display = 'none';
        if (viewTitle) viewTitle.textContent = '微服務來源管理';
        if (viewDesc) viewDesc.textContent = '集中管理微服務來源、Agent 資料介面探索、動態連線健康度監控與調用統計。';
        loadSources();
    } else {
        btnKeys?.classList.add('active');
        btnSources?.classList.remove('active');
        if (viewSources) viewSources.style.display = 'none';
        if (viewKeys) viewKeys.style.display = 'block';
        if (viewTitle) viewTitle.textContent = 'API Key 金鑰管理';
        if (viewDesc) viewDesc.textContent = '微服務在向 /register 註冊接入時強制通過金鑰校驗，支援即時啟用與禁用。';
        loadApiKeys();
    }
}

window.addEventListener('hashchange', () => {
    const hashTab = (window.location.hash || '').replace(/^#/, '').toLowerCase();
    if (hashTab === 'keys' || hashTab === 'sources') {
        if (hashTab !== currentTab) {
            switchTab(hashTab, false);
        }
    }
});

// ================= Sources Logic =================

async function loadSources() {
    const tbody = document.getElementById('sources-table-body');
    const emptyState = document.getElementById('empty-state');
    const statCount = document.getElementById('stat-total-sources');
    const statTotalCalls = document.getElementById('stat-total-calls');
    const badgeSourcesCount = document.getElementById('badge-sources-count');
    if (!tbody) return;

    try {
        const [sourcesRes, logsRes] = await Promise.all([
            fetch('/api/sources'),
            fetch('/api/logs').catch(() => null)
        ]);

        const sources = await sourcesRes.json();
        cachedSources = Array.isArray(sources) ? sources : [];

        if (statCount) statCount.textContent = cachedSources.length;
        if (badgeSourcesCount) badgeSourcesCount.textContent = cachedSources.length;

        if (logsRes && statTotalCalls) {
            try {
                const logsData = await logsRes.json();
                statTotalCalls.textContent = `${logsData.totalCalls || 0} 次`;
            } catch {}
        }

        renderSourcesTable(cachedSources);
    } catch (err) {
        console.error('Failed to load sources:', err);
        showToast('無法連接註冊中心 API', 'error');
    }
}

async function openSourceLogsModal(sourceId) {
    const source = cachedSources.find(s => s.id === sourceId) || { id: sourceId, name: '未命名來源', callCount: 0 };
    document.getElementById('source-logs-modal-name').textContent = source.name || '未命名來源';
    document.getElementById('source-logs-modal-id').textContent = source.id;
    document.getElementById('source-logs-modal-count').textContent = `${source.callCount || 0} 次`;

    const tbody = document.getElementById('source-logs-modal-tbody');
    const emptyState = document.getElementById('source-logs-modal-empty');
    if (!tbody) return;

    tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--slate-400); padding: 24px;">載入日誌中...</td></tr>';
    if (emptyState) emptyState.style.display = 'none';

    openModal('source-logs-modal');

    try {
        const response = await fetch('/api/logs');
        const data = await response.json();
        const allLogs = data.recentLogs || [];
        const sourceLogs = allLogs.filter(l => l.sourceId === sourceId);

        document.getElementById('source-logs-modal-count').textContent = `${sourceLogs.length} 次`;

        if (sourceLogs.length === 0) {
            tbody.innerHTML = '';
            if (emptyState) emptyState.style.display = 'block';
            return;
        }

        if (emptyState) emptyState.style.display = 'none';
        tbody.innerHTML = sourceLogs.map(log => {
            const isSuccess = log.status === 'success';
            const statusClass = isSuccess ? 'status-chip success' : 'status-chip error';
            const statusText = isSuccess ? `成功 (${log.statusCode || 200})` : `失敗 (${log.statusCode || 500})`;
            const isDashboard = log.agent === 'Web Dashboard';
            const agentClass = isDashboard ? 'agent-chip dashboard' : 'agent-chip';

            return `
                <tr>
                    <td><span class="log-time">${escapeHtml(formatDate(log.timestamp))}</span></td>
                    <td>
                        <span class="${agentClass}" title="${escapeHtml(log.agent || '')}">
                            ${isDashboard ? '🖥' : '🤖'} ${escapeHtml(log.agent || 'Agent')}
                        </span>
                    </td>
                    <td>
                        <span class="${statusClass}" style="font-size: 11.5px; padding: 2px 8px;">
                            ${escapeHtml(statusText)}
                        </span>
                    </td>
                    <td style="text-align: right;">
                        <span class="log-duration">${escapeHtml(log.durationMs != null ? log.durationMs + 'ms' : '-')}</span>
                    </td>
                </tr>
            `;
        }).join('');
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--rose-600); padding: 20px;">載入日誌失敗：${escapeHtml(err.message)}</td></tr>`;
    }
}

async function triggerRefresh() {
    const refreshIcon = document.getElementById('refresh-icon');
    if (refreshIcon) refreshIcon.style.animation = 'spin 0.8s linear infinite';

    try {
        const response = await fetch('/refresh');
        const data = await response.json();

        if (data.success) {
            cachedSources = data.sources || [];
            const statCount = document.getElementById('stat-total-sources');
            const badgeSourcesCount = document.getElementById('badge-sources-count');
            if (statCount) statCount.textContent = cachedSources.length;
            if (badgeSourcesCount) badgeSourcesCount.textContent = cachedSources.length;
            renderSourcesTable(cachedSources);

            if (data.totalCalls != null) {
                const statTotalCalls = document.getElementById('stat-total-calls');
                if (statTotalCalls) statTotalCalls.textContent = `${data.totalCalls} 次`;
            }

            if (data.prunedCount > 0) {
                showToast(`已重新整理：連線失敗並自動清除 ${data.prunedCount} 個失效來源`, 'info');
            } else {
                showToast('已重新整理：所有服務來源連線正常', 'success');
            }
        } else {
            await loadSources();
        }
    } catch (err) {
        await loadSources();
    } finally {
        if (refreshIcon) refreshIcon.style.animation = '';
    }
}

function renderSourcesTable(sources) {
    const tbody = document.getElementById('sources-table-body');
    const emptyState = document.getElementById('empty-state');
    if (!tbody) return;

    if (sources.length === 0) {
        tbody.innerHTML = '';
        if (emptyState) emptyState.style.display = 'block';
        return;
    }

    if (emptyState) emptyState.style.display = 'none';
    tbody.innerHTML = sources.map(source => {
        const initials = (source.name || 'SR').substring(0, 2).toUpperCase();
        const callCount = source.callCount || 0;
        const countBadgeClass = callCount > 0 ? 'badge-calls' : 'badge-calls zero';

        return `
            <tr>
                <td>
                    <div class="source-name-cell">
                        <div class="source-avatar">${escapeHtml(initials)}</div>
                        <div>
                            <div>${escapeHtml(source.name || '未命名來源')}</div>
                            <div class="source-id-sub">${escapeHtml(source.id)}</div>
                        </div>
                    </div>
                </td>
                <td style="color: var(--slate-600);">${escapeHtml(source.description || '-')}</td>
                <td>
                    <code class="url-code" title="${escapeHtml(source.callbackUrl)}">${escapeHtml(source.callbackUrl)}</code>
                </td>
                <td style="text-align: center;">
                    <button type="button" class="${countBadgeClass}" onclick="openSourceLogsModal('${escapeHtml(source.id)}')" title="點擊查看「${escapeHtml(source.name || '')}」的調用日誌">
                        <span>📊</span> ${escapeHtml(String(callCount))} 次
                    </button>
                </td>
                <td style="text-align: right;">
                    <div class="actions-cell" style="justify-content: flex-end;">
                        <button class="btn-run" onclick="runSource('${escapeHtml(source.id)}')">
                            <span>▶</span> 執行
                        </button>
                        <button class="btn-delete" onclick="promptDeleteSource('${escapeHtml(source.id)}', '${escapeHtml(source.name)}')">
                            <span>🗑</span> 刪除
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');
}

function handleSearch() {
    const query = (document.getElementById('search-input')?.value || '').toLowerCase().trim();
    if (!query) {
        renderSourcesTable(cachedSources);
        return;
    }

    const filtered = cachedSources.filter(s =>
        (s.name && s.name.toLowerCase().includes(query)) ||
        (s.description && s.description.toLowerCase().includes(query)) ||
        (s.id && s.id.toLowerCase().includes(query)) ||
        (s.callbackUrl && s.callbackUrl.toLowerCase().includes(query))
    );
    renderSourcesTable(filtered);
}

async function runSource(id) {
    currentRunningId = id;
    const source = cachedSources.find(s => s.id === id) || { name: '來源執行', id, callbackUrl: '-' };

    document.getElementById('run-modal-name').textContent = source.name;
    document.getElementById('run-modal-id').textContent = `ID: ${source.id}`;
    document.getElementById('run-modal-url').textContent = source.callbackUrl || '-';

    const statusBadge = document.getElementById('run-modal-status');
    const outputElem = document.getElementById('run-modal-output');
    const legacyOutput = document.getElementById('output');

    statusBadge.className = 'status-chip running';
    statusBadge.textContent = '連線執行中...';
    outputElem.textContent = '正在呼叫來源 callback URL，請稍候...';

    const rerunBtn = document.getElementById('run-modal-rerun-btn');
    if (rerunBtn) {
        rerunBtn.onclick = () => runSource(id);
    }

    openModal('run-modal');

    try {
        const startTime = Date.now();
        const response = await fetch('/run?source_id=' + encodeURIComponent(id));
        const duration = Date.now() - startTime;
        const data = await response.json();

        if (response.ok && data.success) {
            statusBadge.className = 'status-chip success';
            statusBadge.textContent = `成功 (HTTP ${response.status} • ${duration}ms)`;
        } else {
            statusBadge.className = 'status-chip error';
            statusBadge.textContent = `失敗 (HTTP ${response.status} • ${duration}ms)`;
        }

        const formatted = JSON.stringify(data, null, 2);
        outputElem.textContent = formatted;
        if (legacyOutput) legacyOutput.textContent = formatted;
    } catch (error) {
        statusBadge.className = 'status-chip error';
        statusBadge.textContent = '連線失敗';
        outputElem.textContent = error.message;
        if (legacyOutput) legacyOutput.textContent = error.message;
    } finally {
        await loadSources();
    }
}

function copyResultOutput() {
    const text = document.getElementById('run-modal-output')?.textContent;
    if (text) {
        navigator.clipboard.writeText(text).then(() => {
            showToast('已複製執行結果 JSON 到剪貼簿', 'success');
        }).catch(() => {
            showToast('複製失敗', 'error');
        });
    }
}

function promptDeleteSource(id, name) {
    if (!requireAdminOrPrompt('刪除來源')) return;

    pendingDeleteId = id;
    document.getElementById('delete-modal-name').textContent = name || id;
    document.getElementById('delete-modal-id').textContent = id;

    const confirmBtn = document.getElementById('delete-modal-confirm-btn');
    confirmBtn.onclick = executeDeleteSource;
    confirmBtn.disabled = false;
    confirmBtn.textContent = '確認刪除';

    openModal('delete-modal');
}

function deleteSource(id) {
    promptDeleteSource(id, id);
}

async function executeDeleteSource() {
    if (!pendingDeleteId) return;
    const confirmBtn = document.getElementById('delete-modal-confirm-btn');
    confirmBtn.disabled = true;
    confirmBtn.textContent = '刪除中...';

    try {
        const response = await fetch('/delete?id=' + encodeURIComponent(pendingDeleteId), {
            method: 'DELETE',
            headers: getAuthHeaders()
        });

        if (response.status === 401) {
            adminUser = null;
            updateAuthUI();
            showToast('操作失敗：需要管理員身分', 'error');
            return;
        }

        const result = await response.json();

        if (result.success) {
            closeModal('delete-modal');
            showToast('來源已成功自註冊中心移除', 'success');
            await loadSources();
        } else {
            showToast(result.error || '無法刪除來源', 'error');
            confirmBtn.disabled = false;
            confirmBtn.textContent = '確認刪除';
        }
    } catch (err) {
        showToast(err.message || '刪除發生異常', 'error');
        confirmBtn.disabled = false;
        confirmBtn.textContent = '確認刪除';
    } finally {
        pendingDeleteId = null;
    }
}

// ================= API Key Management Logic =================

function maskKey(key) {
    if (!key) return '-';
    if (key.length <= 10) return '••••••••';
    const prefix = key.substring(0, 6);
    const suffix = key.substring(key.length - 4);
    return `${prefix}••••••••${suffix}`;
}

async function loadApiKeys() {
    const tbody = document.getElementById('keys-table-body');
    const emptyState = document.getElementById('keys-empty-state');
    const statTotal = document.getElementById('stat-total-keys');
    const statActive = document.getElementById('stat-active-keys');
    const statDisabled = document.getElementById('stat-disabled-keys');
    const badgeKeysCount = document.getElementById('badge-keys-count');
    if (!tbody) return;

    if (!adminUser) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--slate-500); padding: 36px;">🔒 請先登入管理員帳號以查看和管理 API Key</td></tr>';
        if (statTotal) statTotal.textContent = '-';
        if (statActive) statActive.textContent = '-';
        if (statDisabled) statDisabled.textContent = '-';
        if (badgeKeysCount) badgeKeysCount.textContent = '0';
        return;
    }

    try {
        const response = await fetch('/api/keys', {
            headers: getAuthHeaders()
        });

        if (response.status === 401) {
            adminUser = null;
            updateAuthUI();
            return;
        }

        const data = await response.json();
        cachedApiKeys = Array.isArray(data) ? data : [];

        const activeCount = cachedApiKeys.filter(k => k.status === 'active').length;
        const disabledCount = cachedApiKeys.filter(k => k.status === 'disabled').length;

        if (statTotal) statTotal.textContent = cachedApiKeys.length;
        if (statActive) statActive.textContent = activeCount;
        if (statDisabled) statDisabled.textContent = disabledCount;
        if (badgeKeysCount) badgeKeysCount.textContent = cachedApiKeys.length;

        renderKeysTable(cachedApiKeys);
    } catch (err) {
        console.error('Failed to load API keys:', err);
        showToast('無法載入 API Key 清單', 'error');
    }
}

function renderKeysTable(keys) {
    const tbody = document.getElementById('keys-table-body');
    const emptyState = document.getElementById('keys-empty-state');
    if (!tbody) return;

    if (keys.length === 0) {
        tbody.innerHTML = '';
        if (emptyState) emptyState.style.display = 'block';
        return;
    }

    if (emptyState) emptyState.style.display = 'none';

    tbody.innerHTML = keys.map(key => {
        const isRevealed = revealedKeyIds.has(key.id);
        const displayKey = isRevealed ? key.key : maskKey(key.key);
        const isActive = key.status === 'active';
        const statusClass = isActive ? 'status-chip active' : 'status-chip disabled';
        const statusText = isActive ? '🟢 啟用中' : '🔴 已禁用';

        const toggleBtn = isActive
            ? `<button class="btn-toggle-disable" onclick="toggleKeyStatus('${escapeHtml(key.id)}', 'disabled')" title="點擊禁用此 Key，禁用後將無法註冊微服務">🚫 禁用</button>`
            : `<button class="btn-toggle-enable" onclick="toggleKeyStatus('${escapeHtml(key.id)}', 'active')" title="點擊啟用此 Key">✅ 啟用</button>`;

        return `
            <tr>
                <td>
                    <div style="font-weight: 700; color: var(--slate-900);">${escapeHtml(key.name || '未命名金鑰')}</div>
                    <div style="font-size: 11px; color: var(--slate-400); font-family: monospace; margin-top: 2px;">ID: ${escapeHtml(key.id)}</div>
                </td>
                <td>
                    <div class="key-code-wrap">
                        <code class="key-code ${isRevealed ? '' : 'masked'}" id="key-text-${escapeHtml(key.id)}">${escapeHtml(displayKey)}</code>
                        <button class="btn-reveal" onclick="toggleRevealKey('${escapeHtml(key.id)}')" title="${isRevealed ? '隱藏金鑰' : '顯示完整金鑰'}">
                            ${isRevealed ? '🙈' : '👁️'}
                        </button>
                        <button class="btn-copy" onclick="copyKeyText('${escapeHtml(key.key)}')" title="複製完整金鑰">
                            📋 複製
                        </button>
                    </div>
                </td>
                <td style="text-align: center;">
                    <span class="${statusClass}" style="font-size: 12px; padding: 3px 10px;">${escapeHtml(statusText)}</span>
                </td>
                <td style="color: var(--slate-600); font-size: 12.5px;">${escapeHtml(formatDate(key.createdAt))}</td>
                <td style="color: var(--slate-500); font-size: 12.5px;">
                    ${key.lastUsedAt ? escapeHtml(formatDate(key.lastUsedAt)) : '<span style="color: var(--slate-400);">從未調用</span>'}
                </td>
                <td style="text-align: right;">
                    <div class="actions-cell" style="justify-content: flex-end;">
                        ${toggleBtn}
                        <button class="btn-delete" onclick="promptDeleteKey('${escapeHtml(key.id)}')">
                            🗑 刪除
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');
}

function toggleRevealKey(id) {
    if (revealedKeyIds.has(id)) {
        revealedKeyIds.delete(id);
    } else {
        revealedKeyIds.add(id);
    }
    renderKeysTable(cachedApiKeys);
}

function copyKeyText(text) {
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
        showToast('已複製 API Key 到剪貼簿', 'success');
    }).catch(() => {
        showToast('複製失敗', 'error');
    });
}

async function toggleKeyStatus(id, newStatus) {
    if (!requireAdminOrPrompt('變更金鑰狀態')) return;

    const key = cachedApiKeys.find(k => k.id === id);
    try {
        const response = await fetch('/api/keys/status', {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ id, status: newStatus })
        });

        if (response.status === 401) {
            adminUser = null;
            updateAuthUI();
            showToast('操作失敗：需要管理員身分', 'error');
            return;
        }

        const result = await response.json();
        if (result.success) {
            const actionText = newStatus === 'active' ? '啟用' : '禁用';
            showToast(`API Key「${key?.name || id}」已成功${actionText}`, 'success');
            await loadApiKeys();
        } else {
            showToast(result.error || '操作失敗', 'error');
        }
    } catch (err) {
        showToast(err.message || '操作異常', 'error');
    }
}

function handleKeySearch() {
    const query = (document.getElementById('key-search-input')?.value || '').toLowerCase().trim();
    if (!query) {
        renderKeysTable(cachedApiKeys);
        return;
    }

    const filtered = cachedApiKeys.filter(k =>
        (k.name && k.name.toLowerCase().includes(query)) ||
        (k.key && k.key.toLowerCase().includes(query)) ||
        (k.id && k.id.toLowerCase().includes(query)) ||
        (k.status && k.status.toLowerCase().includes(query))
    );
    renderKeysTable(filtered);
}

function openCreateKeyModal() {
    if (!requireAdminOrPrompt('建立 API Key')) return;

    const nameInput = document.getElementById('new-key-name');
    if (nameInput) nameInput.value = '';
    regenerateRandomKey();
    openModal('create-key-modal');
    setTimeout(() => nameInput?.focus(), 100);
}

function regenerateRandomKey() {
    const keyInput = document.getElementById('new-key-value');
    if (!keyInput) return;

    let randomPart = '';
    if (window.crypto && window.crypto.getRandomValues) {
        const arr = new Uint8Array(16);
        window.crypto.getRandomValues(arr);
        randomPart = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    } else {
        randomPart = Math.random().toString(36).substring(2, 10) + Math.random().toString(36).substring(2, 10);
    }
    keyInput.value = `rc_${randomPart}`;
}

async function submitCreateKey() {
    if (!requireAdminOrPrompt('建立 API Key')) return;

    const nameInput = document.getElementById('new-key-name');
    const valueInput = document.getElementById('new-key-value');
    const submitBtn = document.getElementById('create-key-submit-btn');

    const name = (nameInput?.value || '').trim();
    const key = (valueInput?.value || '').trim();

    if (!name) {
        showToast('請輸入金鑰名稱 / 用途備註', 'error');
        nameInput?.focus();
        return;
    }

    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '建立中...';
    }

    try {
        const response = await fetch('/api/keys', {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ name, key: key || undefined })
        });

        if (response.status === 401) {
            adminUser = null;
            updateAuthUI();
            showToast('操作失敗：需要管理員身分', 'error');
            return;
        }

        const result = await response.json();

        if (response.ok && result.success) {
            closeModal('create-key-modal');
            lastCreatedKey = result.key.key;

            document.getElementById('created-modal-name').textContent = result.key.name;
            document.getElementById('created-modal-key').textContent = result.key.key;
            document.querySelectorAll('.created-key-slot').forEach(el => {
                el.textContent = result.key.key;
            });

            openModal('key-created-modal');
            showToast('API Key 建立成功！', 'success');
            await loadApiKeys();
        } else {
            showToast(result.error || '建立 API Key 失敗', 'error');
        }
    } catch (err) {
        showToast(err.message || '建立發生異常', 'error');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = '確認建立';
        }
    }
}

function copyCreatedKey() {
    if (!lastCreatedKey) return;
    copyKeyText(lastCreatedKey);
}

function copyCreatedKeyAndClose() {
    copyCreatedKey();
    closeModal('key-created-modal');
}

function promptDeleteKey(id, name) {
    if (!requireAdminOrPrompt('刪除 API Key')) return;

    const key = cachedApiKeys.find(k => k.id === id);
    const keyName = name || key?.name || id;
    pendingDeleteKeyId = id;
    document.getElementById('delete-key-modal-name').textContent = keyName;
    document.getElementById('delete-key-modal-id').textContent = id;

    const confirmBtn = document.getElementById('delete-key-modal-confirm-btn');
    confirmBtn.onclick = executeDeleteKey;
    confirmBtn.disabled = false;
    confirmBtn.textContent = '確認刪除';

    openModal('delete-key-modal');
}

async function executeDeleteKey() {
    if (!pendingDeleteKeyId) return;
    const confirmBtn = document.getElementById('delete-key-modal-confirm-btn');
    confirmBtn.disabled = true;
    confirmBtn.textContent = '刪除中...';

    try {
        const response = await fetch('/api/keys/delete', {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ id: pendingDeleteKeyId })
        });

        if (response.status === 401) {
            adminUser = null;
            updateAuthUI();
            showToast('操作失敗：需要管理員身分', 'error');
            return;
        }

        const result = await response.json();

        if (result.success) {
            closeModal('delete-key-modal');
            showToast('API Key 已成功刪除', 'success');
            await loadApiKeys();
        } else {
            showToast(result.error || '無法刪除 API Key', 'error');
            confirmBtn.disabled = false;
            confirmBtn.textContent = '確認刪除';
        }
    } catch (err) {
        showToast(err.message || '刪除發生異常', 'error');
        confirmBtn.disabled = false;
        confirmBtn.textContent = '確認刪除';
    } finally {
        pendingDeleteKeyId = null;
    }
}

// ================= Startup Initialization =================
window.addEventListener('DOMContentLoaded', async () => {
    // Admin login is Step 1:
    // If no adminToken exists, immediately show auth screen and DO NOT load data!
    if (!adminToken) {
        showAuthScreen();
        return;
    }

    const isAuthenticated = await checkAuthStatus();
    if (!isAuthenticated) {
        showAuthScreen();
        return;
    }

    // Authenticated: reveal dashboard and load data
    showDashboard();
    const initialTab = getInitialTab();
    switchTab(initialTab, false);
    loadSources();
    loadApiKeys();
});
