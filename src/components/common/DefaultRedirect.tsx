import { Navigate } from "react-router";
import { useRbacStore, RBAC_PERMISSIONS } from "@/stores";
import { ADMIN_ACCESS_PERMISSIONS, EXPLORER_ACCESS_PERMISSIONS } from "@/lib/navAccess";
import { Loader2 } from "lucide-react";

/**
 * Redirects users to the appropriate default page based on their role and permissions.
 * Checks what pages the user has access to and redirects to the first available one.
 */
export const DefaultRedirect = () => {
  const {
    isAuthenticated,
    isInitialized,
    isLoading,
    isAdmin,
    hasPermission,
    hasAnyPermission,
  } = useRbacStore();

  // Show loading while checking authentication
  if (!isInitialized || isLoading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-purple-500" />
      </div>
    );
  }

  // Redirect to login if not authenticated
  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  // Check what pages user has access to, in priority order.
  // chouse-fleet pivots the default landing to /fleet — operators arriving at
  // the app should see every cluster, not a single-connection home.
  // The same permission the /fleet route asks for: connections:view alone opens
  // Admin › Connections, not Fleet, and would land on a "no access" page.
  const canViewFleet = hasAnyPermission([RBAC_PERMISSIONS.FLEET_VIEW]);
  const canViewOverview = true; // Visible to all authenticated users
  const canViewExplorer = hasAnyPermission(EXPLORER_ACCESS_PERMISSIONS);
  const canViewMetrics = hasAnyPermission([
    RBAC_PERMISSIONS.METRICS_VIEW,
    RBAC_PERMISSIONS.METRICS_VIEW_ADVANCED,
  ]);
  const canViewLogs = hasAnyPermission([
    RBAC_PERMISSIONS.QUERY_HISTORY_VIEW,
    RBAC_PERMISSIONS.QUERY_HISTORY_VIEW_ALL,
  ]);
  const canViewAdmin = hasAnyPermission(ADMIN_ACCESS_PERMISSIONS);
  const canViewSettings = hasPermission(RBAC_PERMISSIONS.SETTINGS_VIEW);

  // Redirect to first available page in priority order
  if (canViewFleet) {
    return <Navigate to="/fleet" replace />;
  }
  if (canViewOverview) {
    return <Navigate to="/overview" replace />;
  }
  if (canViewExplorer) {
    return <Navigate to="/explorer" replace />;
  }
  if (canViewMetrics) {
    return <Navigate to="/metrics" replace />;
  }
  if (canViewLogs) {
    return <Navigate to="/logs" replace />;
  }
  if (canViewAdmin) {
    return <Navigate to="/admin" replace />;
  }
  if (canViewSettings) {
    return <Navigate to="/settings" replace />;
  }

  // If user has no access to any page, show a message
  // (This should rarely happen as most roles have at least Explorer access)
  return (
    <div className="flex items-center justify-center h-full">
      <div className="text-center">
        <h1 className="text-2xl font-bold text-paper mb-2">No Access</h1>
        <p className="text-paper-muted">
          You don't have permission to access any pages. Please contact an administrator.
        </p>
      </div>
    </div>
  );
};

export default DefaultRedirect;
