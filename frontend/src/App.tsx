import { useCallback, useEffect, useState } from 'react'
import { getReadyStatus, type ServiceStatus } from './api'

type View = 'workspace' | 'tasks' | 'results' | 'admin'

const navigation: { id: View; label: string; icon: string }[] = [
  { id: 'workspace', label: '工作台', icon: '⌂' },
  { id: 'tasks', label: '任務', icon: '▤' },
  { id: 'results', label: '工作成果', icon: '▧' },
  { id: 'admin', label: '管理', icon: '⚙' },
]

const adminSections = ['使用概覽', '用戶與額度', 'Agent 配置', '模型配置', '用量']

function App() {
  const [view, setView] = useState<View>('workspace')
  const [service, setService] = useState<ServiceStatus>({ kind: 'loading' })
  const [checking, setChecking] = useState(false)

  const checkService = useCallback(async () => {
    setChecking(true)
    setService({ kind: 'loading' })
    const status = await getReadyStatus()
    setService(status)
    setChecking(false)
  }, [])

  useEffect(() => {
    void checkService()
  }, [checkService])

  useEffect(() => {
    const syncViewFromHash = () => {
      const match = navigation.find((item) => item.id === window.location.hash.slice(1))
      if (match) setView(match.id)
    }
    window.addEventListener('hashchange', syncViewFromHash)
    syncViewFromHash()
    return () => window.removeEventListener('hashchange', syncViewFromHash)
  }, [])

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#workspace" onClick={() => setView('workspace')}>
          <span className="brand-mark" aria-hidden="true">✦</span>
          <span>SuperAgent</span>
        </a>
        <nav className="main-nav" aria-label="主導航">
          {navigation.map((item) => (
            <a
              key={item.id}
              href={`#${item.id}`}
              className={`nav-link${view === item.id ? ' is-active' : ''}`}
              aria-current={view === item.id ? 'page' : undefined}
              onClick={() => setView(item.id)}
            >
              <span className="nav-icon" aria-hidden="true">{item.icon}</span>
              {item.label}
            </a>
          ))}
        </nav>
        <div className="account-placeholder" aria-label="帳戶功能尚未實現">
          <span className="avatar">S</span>
          <span className="account-label">帳戶功能未實現</span>
        </div>
      </header>

      <main className="page-frame">
        {view === 'workspace' && (
          <Workspace
            service={service}
            checking={checking}
            onRetry={() => void checkService()}
          />
        )}
        {view === 'tasks' && (
          <EmptyPage
            eyebrow="工作追蹤"
            title="任務"
            description="任務建立、執行與進度追蹤將於後續課程接入。"
            icon="▤"
          />
        )}
        {view === 'results' && (
          <EmptyPage
            eyebrow="交付與審閱"
            title="工作成果"
            description="成果列表與人工審閱將於後續課程接入。"
            icon="▧"
          />
        )}
        {view === 'admin' && <AdminPage />}
      </main>
      <footer className="footer">
        <span>SuperAgent · 控制面</span>
        <span>初始化版本 · 功能逐步接入中</span>
      </footer>
    </div>
  )
}

function Workspace({
  service,
  checking,
  onRetry,
}: {
  service: ServiceStatus
  checking: boolean
  onRetry: () => void
}) {
  return (
    <>
      <div className="workspace-heading">
        <div>
          <p className="eyebrow">個人工作空間</p>
          <h1>工作台</h1>
        </div>
        <div className={`service-pill service-${service.kind}`} role="status" aria-live="polite">
          <span className="status-dot" />
          <span>
            {service.kind === 'loading' && '正在檢查服務'}
            {service.kind === 'ready' && '服務可用'}
            {service.kind === 'unavailable' && '服務不可用'}
          </span>
        </div>
      </div>

      <div className="workspace-grid">
        <aside className="agent-rail surface">
          <div className="section-heading">
            <div>
              <p className="eyebrow">你的助手</p>
              <h2>Agent</h2>
            </div>
            <span className="small-count">—</span>
          </div>
          <button className="agent-entry is-selected" type="button" aria-current="true">
            <span className="agent-symbol">✦</span>
            <span className="agent-entry-text">
              <strong>SuperAgent</strong>
              <small>工作台服務入口</small>
            </span>
          </button>
          <div className="rail-divider" />
          <p className="muted-copy">Agent 選擇功能將於後續課程接入。</p>
          <div className="rail-bottom">
            <span className="avatar avatar-soft">S</span>
            <span><strong>工作空間</strong><small>本地環境</small></span>
          </div>
        </aside>

        <section className="work-area surface" aria-label="工作目標">
          <div className="work-topline">
            <div className="work-title">
              <span className="agent-symbol large">✦</span>
              <div>
                <h2>SuperAgent</h2>
                <p>理解目標，協調工作</p>
              </div>
            </div>
            <span className="coming-tag">功能預備中</span>
          </div>

          <div className="welcome">
            <div className="welcome-star">✦</div>
            <p className="eyebrow">開始一項工作</p>
            <h2>讓想法，成為下一步</h2>
            <p className="welcome-copy">
              目標輸入、Agent 執行與資料提供將在後續課程接入。
            </p>
          </div>

          <div className="composer" aria-label="工作輸入功能尚未實現">
            <textarea
              disabled
              rows={2}
              aria-label="工作目標"
              placeholder="描述你想完成的工作……"
            />
            <div className="composer-footer">
              <div className="composer-tools">
                <button className="icon-button" type="button" disabled aria-label="附加資料">
                  <span aria-hidden="true">＋</span>
                </button>
                <span>資料入口尚未實現</span>
              </div>
              <button className="send-button" type="button" disabled aria-label="提交工作">
                ↑
              </button>
            </div>
          </div>
          {service.kind === 'unavailable' && (
            <div className="service-alert" role="alert">
              <div>
                <strong>目前無法確認服務狀態</strong>
                <p>{service.message}</p>
              </div>
              <button className="button button-secondary" type="button" onClick={onRetry} disabled={checking}>
                {checking ? '檢查中…' : '重試'}
              </button>
            </div>
          )}
          {service.kind === 'ready' && (
            <div className="service-meta">後端與資料庫連線正常</div>
          )}
        </section>

        <aside className="work-info surface" aria-label="工作資訊">
          <section className="info-section">
            <div className="section-heading">
              <div><p className="eyebrow">工作追蹤</p><h2>最近任務</h2></div>
              <span className="section-mark">01</span>
            </div>
            <div className="empty-inline">
              <span className="empty-icon">▤</span>
              <p>尚未接入任務功能</p>
            </div>
          </section>
          <section className="info-section">
            <div className="section-heading">
              <div><p className="eyebrow">交付物</p><h2>工作成果</h2></div>
              <span className="section-mark">02</span>
            </div>
            <div className="empty-inline">
              <span className="empty-icon">▧</span>
              <p>尚未接入成果功能</p>
            </div>
          </section>
          <section className="method-card">
            <span className="method-mark">✳</span>
            <h3>工作方法</h3>
            <p>明確目標 → 執行工作 → 審閱交付</p>
            <span className="method-note">後續課程逐步接入</span>
          </section>
        </aside>
      </div>
    </>
  )
}

function EmptyPage({
  eyebrow,
  title,
  description,
  icon,
}: {
  eyebrow: string
  title: string
  description: string
  icon: string
}) {
  return (
    <section className="standalone-page surface">
      <div className="standalone-heading">
        <div><p className="eyebrow">{eyebrow}</p><h1>{title}</h1></div>
        <span className="coming-tag">後續課程接入</span>
      </div>
      <div className="empty-state">
        <span className="empty-state-icon" aria-hidden="true">{icon}</span>
        <h2>功能尚未實現</h2>
        <p>{description}</p>
        <span className="empty-state-caption">目前沒有可顯示的資料</span>
      </div>
    </section>
  )
}

function AdminPage() {
  return (
    <section className="standalone-page surface">
      <div className="standalone-heading">
        <div><p className="eyebrow">平台設定</p><h1>管理</h1></div>
        <span className="coming-tag">管理功能未實現</span>
      </div>
      <div className="admin-layout">
        <nav className="admin-nav" aria-label="管理功能">
          {adminSections.map((section, index) => (
            <button key={section} type="button" disabled className={index === 0 ? 'is-current' : ''}>
              <span className="admin-nav-icon">{['◫', '♙', '✦', '◉', '▥'][index]}</span>
              {section}
              <span className="lock-mark" aria-label="尚未實現">·</span>
            </button>
          ))}
        </nav>
        <div className="admin-content">
          <p className="eyebrow">平台概覽</p>
          <h2>管理入口尚未開放</h2>
          <p className="muted-copy">
            用戶、Agent、模型與用量管理會在後續課程接入。本課不提供虛假的登入、授權或管理操作。
          </p>
          <div className="admin-notice">
            <span className="notice-icon">i</span>
            <span>目前沒有管理資料；不會以示例數據代替真實狀態。</span>
          </div>
        </div>
      </div>
    </section>
  )
}

export default App
