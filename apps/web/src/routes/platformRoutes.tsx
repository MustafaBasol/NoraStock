import { Navigate, type RouteObject } from 'react-router-dom';
import Login from '../pages/auth/Login';
import Signup from '../pages/auth/Signup';
import ForgotPassword from '../pages/auth/ForgotPassword';
import ResetPassword from '../pages/auth/ResetPassword';
import AcceptInvitation from '../pages/auth/AcceptInvitation';
import VerifyEmail from '../pages/auth/VerifyEmail';
import Launch from '../pages/auth/Launch';
import CreateOrganization from '../pages/onboarding/CreateOrganization';
import SettingsLayout from '../components/platform/SettingsLayout';
import Profile from '../pages/settings/Profile';
import Organization from '../pages/settings/Organization';
import Members from '../pages/settings/Members';
import Sites from '../pages/settings/Sites';
import Invitations from '../pages/settings/Invitations';
import ApiKeys from '../pages/settings/ApiKeys';
import Integrations from '../pages/settings/Integrations';
import AuditLog from '../pages/settings/AuditLog';
import Notifications from '../pages/Notifications';
import PlatformOrganizations from '../pages/platform/PlatformOrganizations';
import PlatformIntegrations from '../pages/platform/PlatformIntegrations';

/** Routes reachable without a session (mount at top level, outside the authenticated layout). */
export const platformPublicRoutes: RouteObject[] = [
  { path: '/login', element: <Login /> },
  { path: '/signup', element: <Signup /> },
  { path: '/forgot-password', element: <ForgotPassword /> },
  { path: '/reset-password', element: <ResetPassword /> },
  { path: '/reset-password/:token', element: <ResetPassword /> },
  { path: '/verify-email/:token', element: <VerifyEmail /> },
  { path: '/invite/:token', element: <AcceptInvitation /> },
  { path: '/launch', element: <Launch /> },
];

/**
 * Routes rendered inside the authenticated layout. `/onboarding/create-organization`
 * is self-contained (own full-page layout) but requires a session.
 */
export const platformAppRoutes: RouteObject[] = [
  { path: '/onboarding/create-organization', element: <CreateOrganization /> },
  {
    path: '/settings',
    element: <SettingsLayout />,
    children: [
      { index: true, element: <Navigate to="profile" replace /> },
      { path: 'profile', element: <Profile /> },
      { path: 'organization', element: <Organization /> },
      { path: 'members', element: <Members /> },
      { path: 'sites', element: <Sites /> },
      { path: 'invitations', element: <Invitations /> },
      { path: 'api-keys', element: <ApiKeys /> },
      { path: 'integrations', element: <Integrations /> },
      { path: 'audit-log', element: <AuditLog /> },
    ],
  },
  { path: '/notifications', element: <Notifications /> },
  { path: '/platform', element: <PlatformOrganizations /> },
  { path: '/platform/integrations', element: <PlatformIntegrations /> },
];
