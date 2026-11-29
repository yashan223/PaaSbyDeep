import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { WebSocketProvider } from './context/WebSocketContext';
import Layout from './components/Layout';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import AppList from './pages/AppList';
import AppDetail from './pages/AppDetail';
import AddApp from './pages/AddApp';
import EditApp from './pages/EditApp';
import GitHubConnect from './pages/GitHubConnect';
import LiveLogs from './pages/LiveLogs';
import Domains from './pages/Domains';
import Services from './pages/Services';
import AuditLogs from './pages/AuditLogs';
import Users from './pages/Users';
import Nodes from './pages/Nodes';
import Settings from './pages/Settings';

function ProtectedRoute({ children }) {
  const { isAuthenticated } = useAuth();
  return isAuthenticated ? children : <Navigate to="/login" replace />;
}

function AdminRoute({ children }) {
  const { user } = useAuth();
  return (user?.role || 'user') === 'admin' ? children : <Navigate to="/" replace />;
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route
        path="/"
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        <Route index element={<Dashboard />} />
        <Route path="apps" element={<AppList />} />
        <Route path="apps/new" element={<AddApp />} />
        <Route path="apps/:id" element={<AppDetail />} />
        <Route path="apps/:id/edit" element={<EditApp />} />
        <Route path="domains" element={<Domains />} />
        <Route path="databases" element={<Services />} />
        <Route path="services" element={<Services />} />
        <Route path="nodes" element={<AdminRoute><Nodes /></AdminRoute>} />
        <Route path="logs" element={<AdminRoute><LiveLogs /></AdminRoute>} />
        <Route path="github" element={<AdminRoute><GitHubConnect /></AdminRoute>} />
        <Route path="users" element={<AdminRoute><Users /></AdminRoute>} />
        <Route path="audit" element={<AdminRoute><AuditLogs /></AdminRoute>} />
        <Route path="settings" element={<Settings />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function App() {
  return (
    <ThemeProvider>
      <BrowserRouter>
        <AuthProvider>
          <WebSocketProvider>
            <AppRoutes />
          </WebSocketProvider>
        </AuthProvider>
      </BrowserRouter>
    </ThemeProvider>
  );
}

export default App;
