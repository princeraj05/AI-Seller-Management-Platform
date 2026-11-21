import React, { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Package, Plus, Search, Filter, Eye, Edit, Trash2, RefreshCw, AlertCircle, Sparkles, ExternalLink } from 'lucide-react';
import { getProductsApi, deleteProductApi } from '../../services/productService';
import { getCategoriesApi } from '../../services/categoryService';
import { getMarketplaceListingStatusSummaryApi } from '../../services/channelService';
import ProductImage from '../../components/common/ProductImage';

// Canonical frontend display configuration for marketplace statuses
export const MARKETPLACE_STATUS_CONFIG = {
  NOT_SUBMITTED: {
    label: 'Not Submitted',
    className: 'bg-slate-100 text-slate-600 border-slate-200',
  },
  DRAFT: {
    label: 'Draft Submission',
    className: 'bg-slate-100 text-slate-700 border-slate-300',
  },
  READY: {
    label: 'Ready to Submit',
    className: 'bg-blue-50 text-blue-700 border-blue-200',
  },
  VALIDATION_FAILED: {
    label: 'Validation Failed',
    className: 'bg-rose-50 text-rose-700 border-rose-200',
  },
  DRY_RUN: {
    label: 'Dry Run',
    className: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  },
  DRY_RUN_COMPLETED: {
    label: 'Dry Run Verified',
    className: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  },
  SUBMITTED: {
    label: 'Submitted',
    className: 'bg-sky-50 text-sky-700 border-sky-200',
  },
  SANDBOX_SUBMITTED: {
    label: 'Sandbox Submitted',
    className: 'bg-sky-50 text-sky-700 border-sky-200',
  },
  PROCESSING: {
    label: 'Processing',
    className: 'bg-amber-50 text-amber-700 border-amber-200',
  },
  ACCEPTED: {
    label: 'Accepted (Sandbox)',
    className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  REJECTED: {
    label: 'Rejected',
    className: 'bg-red-50 text-red-700 border-red-200',
  },
  ERROR: {
    label: 'Error',
    className: 'bg-red-50 text-red-700 border-red-200',
  },
};

/**
 * Maps raw backend submission status to safe display metadata.
 * Explicitly guards against falsely inferring "Published" or "Live" for any status.
 */
export function getMarketplaceStatusDisplay(rawStatus) {
  if (!rawStatus) return MARKETPLACE_STATUS_CONFIG.NOT_SUBMITTED;
  const key = String(rawStatus).toUpperCase().trim();
  if (MARKETPLACE_STATUS_CONFIG[key]) {
    return MARKETPLACE_STATUS_CONFIG[key];
  }
  return {
    label: String(rawStatus).replace(/_/g, ' '),
    className: 'bg-slate-100 text-slate-600 border-slate-200',
  };
}

export default function ProductCatalog() {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [categories, setCategories] = useState([]);
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [deletingId, setDeletingId] = useState(null);

  // Marketplace Statuses State
  const [marketplaceStatuses, setMarketplaceStatuses] = useState({});
  const [statusesLoading, setStatusesLoading] = useState(false);
  const [statusesError, setStatusesError] = useState(null);
  const statusRequestIdRef = useRef(0);

  const fetchCategories = async () => {
    try {
      const res = await getCategoriesApi();
      const list = res?.data?.categories || res?.categories || (Array.isArray(res) ? res : []);
      setCategories(list);
    } catch (err) {
      console.warn('Failed to load categories:', err.message);
    }
  };

  const fetchMarketplaceStatuses = async (items) => {
    statusRequestIdRef.current += 1;
    const currentRequestId = statusRequestIdRef.current;

    const validIds = (items || [])
      .map((p) => p._id || p.id)
      .filter((id) => /^[0-9a-fA-F]{24}$/.test(String(id)));

    if (validIds.length === 0) {
      setMarketplaceStatuses({});
      setStatusesLoading(false);
      setStatusesError(null);
      return;
    }

    setStatusesLoading(true);
    setStatusesError(null);

    try {
      const res = await getMarketplaceListingStatusSummaryApi(validIds);
      // Stale response guard: discard if a newer request was dispatched
      if (currentRequestId !== statusRequestIdRef.current) return;
      setMarketplaceStatuses(res?.data?.statuses || res?.statuses || {});
    } catch (err) {
      if (currentRequestId !== statusRequestIdRef.current) return;
      console.warn('Failed to load marketplace statuses:', err.message);
      setStatusesError(err.message || 'Failed to load marketplace statuses');
    } finally {
      if (currentRequestId === statusRequestIdRef.current) {
        setStatusesLoading(false);
      }
    }
  };

  const fetchProducts = async () => {
    setLoading(true);
    setError(null);
    try {
      const params = {};
      if (searchTerm) params.search = searchTerm;
      if (selectedCategory && selectedCategory !== 'All') params.category = selectedCategory;

      const res = await getProductsApi(params);
      const items = res?.data?.products || res?.products || [];
      setProducts(items);
      // Fetch marketplace statuses asynchronously for visible products
      fetchMarketplaceStatuses(items);
    } catch (err) {
      setError(err.message || 'Failed to load products from server.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchCategories();
  }, []);

  useEffect(() => {
    fetchProducts();
  }, [selectedCategory]);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    fetchProducts();
  };

  const handleDelete = async (id, title) => {
    if (!window.confirm(`Are you sure you want to delete "${title || 'this product'}"?`)) {
      return;
    }
    setDeletingId(id);
    try {
      await deleteProductApi(id);
      setProducts((prev) => prev.filter((p) => (p._id || p.id) !== id));
    } catch (err) {
      alert(`Delete failed: ${err.message}`);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-6 font-sans">
      {/* Top Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 tracking-tight">
            All Products ({products.length})
          </h1>
          <p className="text-xs text-slate-500">
            Create, manage and publish your master product catalog across multiple channels.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={fetchProducts}
            className="p-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-medium transition-colors"
            title="Refresh Catalog"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <Link
            to="/products/new"
            className="bg-blue-600 hover:bg-blue-700 text-white font-semibold text-xs px-4 py-2.5 rounded-lg shadow-sm flex items-center gap-1.5 transition-colors"
          >
            <Plus className="w-4 h-4" />
            <span>Add Product</span>
          </Link>
        </div>
      </div>

      {/* Filter Bar */}
      <form
        onSubmit={handleSearchSubmit}
        className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm flex flex-col md:flex-row items-center justify-between gap-4 text-xs"
      >
        <div className="flex items-center gap-3 w-full md:w-auto">
          <div className="relative flex-1 md:w-72">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              placeholder="Search products by SKU or Name..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-9 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <button
            type="submit"
            className="bg-slate-800 hover:bg-slate-900 text-white px-3 py-2 rounded-lg font-semibold"
          >
            Search
          </button>
          <select
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-xs font-medium text-slate-700 focus:outline-none"
          >
            <option value="All">All Categories</option>
            {categories.map((c) => (
              <option key={c._id || c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2 text-slate-500">
          <span>Showing {products.length} items</span>
        </div>
      </form>

      {/* Non-intrusive Marketplace Status Warning Banner */}
      {statusesError && products.length > 0 && !loading && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs text-amber-800">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>Could not refresh marketplace listing statuses: {statusesError}</span>
          </div>
          <button
            onClick={() => fetchMarketplaceStatuses(products)}
            disabled={statusesLoading}
            className="px-3 py-1 bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-lg shrink-0 flex items-center gap-1.5 transition-colors disabled:opacity-50"
            title="Retry Marketplace Statuses"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${statusesLoading ? 'animate-spin' : ''}`} />
            <span>Retry Statuses</span>
          </button>
        </div>
      )}

      {/* Loading & Error States */}
      {loading ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center space-y-3">
          <RefreshCw className="w-8 h-8 text-blue-600 animate-spin mx-auto" />
          <p className="text-xs font-semibold text-slate-600">Loading master product catalog...</p>
        </div>
      ) : error ? (
        <div className="bg-red-50 border border-red-200 rounded-xl p-6 text-center space-y-3 text-red-700 text-xs">
          <AlertCircle className="w-8 h-8 mx-auto text-red-500" />
          <p className="font-bold">{error}</p>
          <button
            onClick={fetchProducts}
            className="px-4 py-2 bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700"
          >
            Retry Loading Products
          </button>
        </div>
      ) : products.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center space-y-3">
          <Package className="w-12 h-12 text-slate-300 mx-auto" />
          <h3 className="font-bold text-slate-800 text-sm">No products found</h3>
          <p className="text-xs text-slate-500">Add your first product to get started.</p>
          <Link
            to="/products/new"
            className="inline-flex items-center gap-1.5 bg-blue-600 text-white font-semibold text-xs px-4 py-2 rounded-lg"
          >
            <Plus className="w-4 h-4" /> Add New Product
          </Link>
        </div>
      ) : (
        /* Products Table */
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs min-w-[850px]">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[10px] font-semibold">
                <tr>
                  <th className="p-4">Product</th>
                  <th className="p-4">SKU</th>
                  <th className="p-4">Category</th>
                  <th className="p-4">Master Price</th>
                  <th className="p-4">Stock</th>
                  <th className="p-4">Amazon</th>
                  <th className="p-4">Flipkart</th>
                  <th className="p-4">Status</th>
                  <th className="p-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {products.map((product) => {
                  const id = product._id || product.id;
                  const title = product.title || product.name;
                  const category = product.categoryName || product.category || 'Fashion';
                  const rawImage = Array.isArray(product.images) && product.images.length > 0
                    ? product.images[0]
                    : null;

                  return (
                    <tr key={id} className="hover:bg-slate-50 transition-colors">
                      <td className="p-4">
                        <div className="flex items-center gap-3">
                          <ProductImage
                            src={rawImage}
                            alt={title}
                            className="w-10 h-10 rounded-lg border border-slate-200 shrink-0"
                            iconClassName="w-4 h-4"
                          />
                          <div>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-bold text-slate-900">{title}</span>
                              {product.aiGenerated && product.aiApproved && (
                                <span
                                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 bg-indigo-50 text-indigo-700 border border-indigo-200/70 rounded text-[9px] font-semibold tracking-wide shrink-0"
                                  title="AI-generated · Seller approved"
                                >
                                  <Sparkles className="w-2.5 h-2.5 text-indigo-500" />
                                  <span>AI Approved</span>
                                </span>
                              )}
                            </div>
                            <span className="text-[11px] text-slate-400 block">{product.brand || 'Bhartiye Crafts'}</span>
                          </div>
                        </div>
                      </td>
                      <td className="p-4 font-mono font-medium text-slate-700">{product.sku}</td>
                      <td className="p-4 text-slate-600">{category}</td>
                      <td className="p-4 font-bold text-slate-900">₹{product.masterPrice}</td>
                      <td className="p-4 font-semibold text-slate-800">{product.stock || 0} pcs</td>

                      {/* Amazon Marketplace Column */}
                      <td className="p-4">
                        {statusesLoading && !marketplaceStatuses[id] ? (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-100 text-slate-500 border border-slate-200 animate-pulse">
                            <RefreshCw className="w-2.5 h-2.5 animate-spin" />
                            <span>Checking...</span>
                          </span>
                        ) : (() => {
                          const prodStatus = marketplaceStatuses[id];
                          // Primary Amazon source: submissions.AMAZON (with prodStatus.amazon fallback)
                          const amazonSub = prodStatus?.submissions?.AMAZON || prodStatus?.amazon;

                          if (amazonSub) {
                            const statusCfg = getMarketplaceStatusDisplay(amazonSub.status);
                            const hasIssues = Array.isArray(amazonSub.issues) && amazonSub.issues.length > 0;
                            return (
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <Link
                                  to={`/channels/amazon?tab=publish&productId=${id}`}
                                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold border ${statusCfg.className} hover:opacity-90 transition-opacity`}
                                  title={
                                    hasIssues
                                      ? `Amazon: ${statusCfg.label} (${amazonSub.issues.length} issue${amazonSub.issues.length > 1 ? 's' : ''}) · Click to view in Publisher`
                                      : `Amazon: ${statusCfg.label} · Click to view in Publisher`
                                  }
                                >
                                  <span>{statusCfg.label}</span>
                                  <ExternalLink className="w-2.5 h-2.5 opacity-70" />
                                </Link>
                              </div>
                            );
                          }

                          // Unsubmitted to Amazon
                          const eligibility = prodStatus?.eligibility;
                          // If eligibility is known from server, respect it; otherwise default to product active state
                          const isEligible = eligibility ? Boolean(eligibility.isEligible) : product.status === 'Active';
                          const notSubmittedCfg = MARKETPLACE_STATUS_CONFIG.NOT_SUBMITTED;

                          return (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium border ${notSubmittedCfg.className}`}
                                title={
                                  !isEligible && eligibility?.reason
                                    ? `Not submitted · ${eligibility.reason}`
                                    : 'Not submitted to Amazon'
                                }
                              >
                                {notSubmittedCfg.label}
                              </span>
                              {isEligible ? (
                                <Link
                                  to={`/channels/amazon?tab=publish&productId=${id}`}
                                  className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-blue-600 hover:text-blue-800 hover:underline transition-colors"
                                  title="Publish this product to Amazon"
                                >
                                  <span>Publish</span>
                                  <ExternalLink className="w-2.5 h-2.5" />
                                </Link>
                              ) : (
                                <span
                                  className="text-[10px] text-slate-400 cursor-help"
                                  title={eligibility?.reason || 'Not eligible for publishing'}
                                >
                                  (Ineligible)
                                </span>
                              )}
                            </div>
                          );
                        })()}
                      </td>

                      {/* Flipkart Marketplace Column (Display-Only Coming Soon) */}
                      <td className="p-4">
                        <span
                          className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-100 text-slate-500 border border-slate-200 cursor-default"
                          title="Flipkart publishing coming soon"
                        >
                          Coming Soon
                        </span>
                      </td>

                      <td className="p-4">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            product.status === 'Active'
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-amber-100 text-amber-700'
                          }`}
                        >
                          {product.status || 'Active'}
                        </span>
                      </td>
                      <td className="p-4 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <Link
                            to={`/channels/amazon?tab=publish&productId=${id}`}
                            className="p-1.5 text-slate-400 hover:text-amber-600 rounded"
                            title="Publish to Amazon"
                          >
                            <ExternalLink className="w-4 h-4" />
                          </Link>
                          <Link
                            to={`/products/${id}`}
                            className="p-1.5 text-slate-400 hover:text-blue-600 rounded"
                            title="View Details"
                          >
                            <Eye className="w-4 h-4" />
                          </Link>
                          <Link
                            to={`/products/${id}/edit`}
                            className="p-1.5 text-slate-400 hover:text-indigo-600 rounded"
                            title="Edit Product"
                          >
                            <Edit className="w-4 h-4" />
                          </Link>
                          <button
                            onClick={() => handleDelete(id, title)}
                            disabled={deletingId === id}
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded disabled:opacity-50"
                            title="Delete Product"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
