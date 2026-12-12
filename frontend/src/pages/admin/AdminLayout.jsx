import { Outlet, useNavigate } from 'react-router-dom';
import { useMemo, useState } from 'react';
import RoleLayoutShell from '../../components/layout/RoleLayoutShell';
import { useAuth } from '../../hooks/useAuth';

export default function AdminLayout() {
  const { user, logout, toggleLang, lang, i } = useAuth();
  const navigate = useNavigate();
  const [searchTerm, setSearchTerm] = useState('');

  const navLinks = [
    { to: '/admin', icon: 'dashboard', label: i('campusOverview'), end: true },
    { to: '/admin/rooms', icon: 'meeting_room', label: i('campusRooms') },
    { to: '/admin/terminals', icon: 'pin', label: i('campusTerminals') },
    { to: '/admin/users', icon: 'groups', label: i('campusUsers') },
    { to: '/admin/academic', icon: 'school', label: lang === 'ar' ? 'الإدارة الأكاديمية' : 'Academic' },
    { to: '/admin/schedule', icon: 'calendar_month', label: i('campusSchedule') },
    { to: '/admin/reports', icon: 'analytics', label: i('campusReports') },
    { to: '/admin/settings', icon: 'settings', label: i('settings') },
  ];

  const initials = useMemo(() => {
    const source = user?.name || user?.name_en || user?.email || 'AD';
    return source
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || 'AD';
  }, [user]);

  const searchItems = navLinks
    .filter((link) => !link.end)
    .map((link) => ({
      key: link.to,
      label: link.label,
      subLabel: 'Admin section',
      to: link.to,
    }))
    .filter((item) => item.label.toLowerCase().includes(searchTerm.toLowerCase()));

  async function handleLogout() {
    if (!(await logout())) return;
    navigate('/login', { replace: true });
  }

  return (
    <RoleLayoutShell
      role="admin"
      brandTitle={i('appName')}
      roleLabel={i('admin')}
      initials={initials}
      userName={user?.name || user?.name_en || 'Administrator'}
      userMeta={user?.email || 'System Owner'}
      navLinks={navLinks}
      onLogout={handleLogout}
      searchTerm={searchTerm}
      onSearchTermChange={setSearchTerm}
      searchPlaceholder={i('campusSearchPortal')}
      searchResults={searchItems}
      onSearchSelect={(item) => {
        setSearchTerm('');
        navigate(item.to);
      }}
      notificationCount={0}
      onNotificationClick={() => navigate('/admin/reports')}
      lang={lang}
      onToggleLang={toggleLang}
      profileItems={[
        {
          key: 'settings',
          label: i('settings'),
          icon: 'settings',
          onClick: () => navigate('/admin/settings'),
        },
        {
          key: 'logout',
          label: i('logout'),
          icon: 'logout',
          onClick: handleLogout,
          danger: true,
        },
      ]}
    >
      <Outlet />
    </RoleLayoutShell>
  );
}
