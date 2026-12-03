/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { deleteApp, initializeApp } from 'firebase/app';
import {
  User,
  createUserWithEmailAndPassword,
  getAuth,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
} from 'firebase/auth';
import {
  Timestamp,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  AppUser,
  CartItem,
  CashierClosing,
  Order,
  Product,
  StoreProfile,
  UserRole,
} from '../types/pos';
import { sanitizeReceiptTexts, sanitizeSafeImageUrl } from '../utils/sanitize';
import { OperationType, auth, db, firebaseConfig, handleFirestoreError } from './firebase';

export const BOOTSTRAP_ADMIN_EMAILS = [
  'halimmaulana133@gmail.com',
  'halimmaulana313@gmail.com',
  'haimmaulana313@gmail.com',
] as const;
export const BOOTSTRAP_ADMIN_EMAIL = 'halimmaulana133@gmail.com';
export const DEFAULT_STORE_DOC_ID = 'default';

const ID_REGEX = /^[a-zA-Z0-9_\-]+$/;

function sanitizeFirestoreId(raw: string, fallbackPrefix = 'doc'): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\-]/g, '-').slice(0, 128);
  if (cleaned && ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  return `${fallbackPrefix}-${Date.now()}`;
}

function clipString(value: string | undefined | null, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function optionalClipString(value: string | undefined | null, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function compactImageForFirestore(
  value: string | undefined | null,
  maxLen: number,
  allowPresetSvg = false
): string | undefined {
  const safe = sanitizeSafeImageUrl(value, { allowPresetSvg, maxLength: maxLen });
  return safe;
}

function clampNumber(value: unknown, min: number, max: number, fallback = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function buildStaffUids(ownerUid: string, extraUids: string[] = []): string[] {
  const unique = Array.from(new Set([ownerUid, ...extraUids].filter((u) => ID_REGEX.test(u))));
  return unique.slice(0, 20);
}

export function isBootstrapAdminUser(user: User | null): boolean {
  const normalizedEmail = user?.email?.trim().toLowerCase() || '';
  return Boolean(
    user &&
      user.emailVerified &&
      (BOOTSTRAP_ADMIN_EMAILS as readonly string[]).includes(normalizedEmail)
  );
}

const inFlightProfileSyncs = new Map<string, Promise<AppUser>>();

/**
 * Ensures /users/{uid} (and /admins/{uid} for verified bootstrap admin) exists cleanly.
 * Deduplicated per UID so concurrent auth triggers never race on create/update.
 */
export async function syncFirebaseUserProfile(firebaseUser: User): Promise<AppUser> {
  const uid = sanitizeFirestoreId(firebaseUser.uid, 'usr');
  const existingTask = inFlightProfileSyncs.get(uid);
  if (existingTask) {
    return existingTask;
  }

  const task = (async (): Promise<AppUser> => {
    const userDocRef = doc(db, 'users', uid);
    const path = `users/${uid}`;
    const isBootstrap = isBootstrapAdminUser(firebaseUser);
    const email = clipString((firebaseUser.email || `${uid}@kasirku.local`).toLowerCase(), 200);
    const displayName = clipString(
      firebaseUser.displayName?.trim() || email.split('@')[0] || 'Pengguna KasirKu',
      100
    );
    const photoURL = compactImageForFirestore(firebaseUser.photoURL, 500, false);

    let existingSnap;
    try {
      existingSnap = await getDoc(userDocRef);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
    }

    if (!existingSnap.exists()) {
      const isPrimaryOwner = email === BOOTSTRAP_ADMIN_EMAIL;
      if (!isPrimaryOwner) {
        try {
          const revokedSnap = await getDoc(doc(db, 'revokedUsers', uid));
          if (revokedSnap.exists()) {
            throw new Error('auth/account-deleted');
          }
        } catch (err) {
          if (err instanceof Error && err.message === 'auth/account-deleted') {
            throw err;
          }
        }
      }

      if (!firebaseUser.emailVerified) {
        throw new Error('auth/email-not-verified');
      }

      const role: UserRole = isBootstrap ? 'master' : 'cashier';
      const payload: Record<string, unknown> = {
        uid,
        displayName,
        email,
        role,
        isActive: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        lastLoginAt: serverTimestamp(),
      };
      if (photoURL) {
        payload.photoURL = photoURL;
      }

      try {
        await setDoc(userDocRef, payload);
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }

      if (isBootstrap) {
        const adminPath = `admins/${uid}`;
        try {
          await setDoc(doc(db, 'admins', uid), {
            uid,
            email,
            assignedBy: uid,
            createdAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, adminPath);
        }
      }

      return {
        id: uid,
        name: displayName,
        email,
        role,
        isActive: true,
        createdAt: new Date().toISOString(),
        lastLogin: new Date().toISOString(),
      };
    }

    const data = existingSnap.data();
    const existingRole: UserRole =
      isBootstrap || data.role === 'master' ? 'master' : 'cashier';
    const isActive = data.isActive !== false;
    const resolvedDisplayName = clipString(
      (typeof data.displayName === 'string' && data.displayName.trim()) || displayName,
      100
    );
    const createdAtIso =
      data.createdAt instanceof Timestamp
        ? data.createdAt.toDate().toISOString()
        : new Date().toISOString();

    if (!isActive) {
      return {
        id: uid,
        name: clipString(data.displayName || displayName, 100),
        email: clipString(data.email || email, 200),
        role: existingRole,
        phone: optionalClipString(data.phone, 32),
        isActive: false,
        createdAt: createdAtIso,
        lastLogin:
          data.lastLoginAt instanceof Timestamp
            ? data.lastLoginAt.toDate().toISOString()
            : undefined,
      };
    }

    // Master/Admin roles always require verified email; Master-provisioned active cashiers may operate directly
    if (existingRole === 'master' && !firebaseUser.emailVerified) {
      throw new Error('auth/email-not-verified');
    }

    const updatePayload: Record<string, unknown> = {
      displayName: resolvedDisplayName,
      lastLoginAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (photoURL) {
      updatePayload.photoURL = photoURL;
    }
    if (isBootstrap && data.role !== 'master') {
      updatePayload.role = 'master';
    }

    try {
      await updateDoc(userDocRef, updatePayload);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }

    if (isBootstrap) {
      const adminPath = `admins/${uid}`;
      const adminRef = doc(db, 'admins', uid);
      try {
        const adminSnap = await getDoc(adminRef);
        if (!adminSnap.exists()) {
          await setDoc(adminRef, {
            uid,
            email,
            assignedBy: uid,
            createdAt: serverTimestamp(),
          });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, adminPath);
      }
    }

    return {
      id: uid,
      name: clipString(data.displayName || displayName, 100),
      email: clipString(data.email || email, 200),
      role: existingRole,
      phone: optionalClipString(data.phone, 32),
      isActive,
      createdAt: createdAtIso,
      lastLogin: new Date().toISOString(),
    };
  })().finally(() => {
    inFlightProfileSyncs.delete(uid);
  });

  inFlightProfileSyncs.set(uid, task);
  return task;
}

/**
 * Real-time listener for the signed-in user's own /users/{uid} record so role/active status
 * updates (e.g. revocation by Master) apply immediately without reload.
 */
export function subscribeCurrentUserProfile(
  uid: string,
  isBootstrap: boolean,
  onProfileUpdate: (user: AppUser | null) => void
): () => void {
  const safeUid = sanitizeFirestoreId(uid, 'usr');
  const path = `users/${safeUid}`;
  return onSnapshot(
    doc(db, 'users', safeUid),
    (snap) => {
      if (!snap.exists()) {
        onProfileUpdate(null);
        return;
      }
      const d = snap.data();
      onProfileUpdate({
        id: d.uid || safeUid,
        name: clipString(d.displayName || 'Pengguna', 100),
        email: clipString(d.email || '', 200),
        role: isBootstrap || d.role === 'master' ? 'master' : 'cashier',
        phone: optionalClipString(d.phone, 32),
        isActive: d.isActive !== false,
        createdAt:
          d.createdAt instanceof Timestamp
            ? d.createdAt.toDate().toISOString()
            : new Date().toISOString(),
        lastLogin:
          d.lastLoginAt instanceof Timestamp
            ? d.lastLoginAt.toDate().toISOString()
            : undefined,
      });
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
}

/**
 * Seeds initial store, products, and (when genuinely empty) initial orders/closings
 * so Master's initial data is persisted in Firestore and balanced for all cashiers.
 */
export async function seedInitialStoreAndProductsIfEmpty(
  ownerUid: string,
  store: StoreProfile,
  products: Product[],
  initialOrders: Order[] = [],
  initialClosings: CashierClosing[] = []
): Promise<void> {
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const storeRef = doc(db, 'stores', DEFAULT_STORE_DOC_ID);
  const storeSnap = await getDoc(storeRef).catch((err) =>
    handleFirestoreError(err, OperationType.GET, `stores/${DEFAULT_STORE_DOC_ID}`)
  );

  const existingStaff =
    storeSnap.exists() && Array.isArray(storeSnap.data().staffUids)
      ? (storeSnap.data().staffUids as string[])
      : [safeOwnerUid];

  if (!storeSnap.exists()) {
    await upsertStoreInFirestore(store, safeOwnerUid, existingStaff);
  }

  const productsCheck = await getDocs(query(collection(db, 'products'), limit(1))).catch((err) =>
    handleFirestoreError(err, OperationType.LIST, 'products')
  );

  if (productsCheck.empty && products.length > 0) {
    await syncProductsBatchToFirestore(products, safeOwnerUid, existingStaff);
  }

  if (initialOrders.length > 0) {
    const ordersCheck = await getDocs(query(collection(db, 'posOrders'), limit(1))).catch((err) =>
      handleFirestoreError(err, OperationType.LIST, 'posOrders')
    );
    if (ordersCheck.empty) {
      await syncOrdersBatchToFirestore(initialOrders, safeOwnerUid, existingStaff, false);
    }
  }

  if (initialClosings.length > 0) {
    const closingsCheck = await getDocs(
      query(collection(db, 'cashierClosings'), limit(1))
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, 'cashierClosings'));
    if (closingsCheck.empty) {
      for (const closing of initialClosings) {
        await saveCashierClosingToFirestore(
          closing,
          safeOwnerUid,
          closing.cashierUid || safeOwnerUid,
          existingStaff
        );
      }
    }
  }
}

export async function upsertStoreInFirestore(
  store: StoreProfile,
  ownerUid: string,
  staffUids: string[] = [],
  exactStaffList = false
): Promise<void> {
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const storeRef = doc(db, 'stores', DEFAULT_STORE_DOC_ID);
  const path = `stores/${DEFAULT_STORE_DOC_ID}`;

  let existingSnap;
  try {
    existingSnap = await getDoc(storeRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }

  const existingStaff =
    existingSnap.exists() && Array.isArray(existingSnap.data().staffUids)
      ? (existingSnap.data().staffUids as string[])
      : [];
  const mergedStaff =
    exactStaffList && staffUids.length > 0
      ? buildStaffUids(safeOwnerUid, staffUids)
      : buildStaffUids(safeOwnerUid, [...existingStaff, ...staffUids]);

  const logoUrl = compactImageForFirestore(store.logoUrl, 350000, true);
  const qrisImageUrl = compactImageForFirestore(store.qrisImageUrl, 350000, false);
  const instagram = optionalClipString(store.instagram, 80);
  const wifiName = optionalClipString(store.wifiName, 80);
  const wifiPassword = optionalClipString(store.wifiPassword, 80);
  const qrisMerchantName = optionalClipString(store.qrisMerchantName, 120);
  const qrisNmid = optionalClipString(store.qrisNmid, 80);
  const receiptTexts = sanitizeReceiptTexts(store.receiptTexts);

  const fields: Record<string, unknown> = {
    staffUids: mergedStaff,
    storeName: clipString(store.storeName?.trim() || 'KasirKu Store', 120),
    tagline: clipString(store.tagline || '', 200),
    address: clipString(store.address || '', 300),
    phone: clipString(store.phone || '', 40),
    footerNote: clipString(store.footerNote || '', 500),
    enableTax: Boolean(store.enableTax),
    taxPercentage: clampNumber(store.taxPercentage, 0, 100, 0),
    enableServiceCharge: Boolean(store.enableServiceCharge),
    serviceChargePercentage: clampNumber(store.serviceChargePercentage, 0, 100, 0),
    lowStockThreshold: clampNumber(store.lowStockThreshold, 0, 10000, 10),
    currency: clipString(store.currency || 'IDR', 10),
    receiptTexts: receiptTexts ?? {},
    updatedAt: serverTimestamp(),
  };

  if (instagram !== undefined) fields.instagram = instagram;
  if (wifiName !== undefined) fields.wifiName = wifiName;
  if (wifiPassword !== undefined) fields.wifiPassword = wifiPassword;
  if (logoUrl !== undefined) fields.logoUrl = logoUrl;
  if (qrisImageUrl !== undefined) fields.qrisImageUrl = qrisImageUrl;
  if (qrisMerchantName !== undefined) fields.qrisMerchantName = qrisMerchantName;
  if (qrisNmid !== undefined) fields.qrisNmid = qrisNmid;

  if (!existingSnap.exists()) {
    try {
      await setDoc(storeRef, {
        id: DEFAULT_STORE_DOC_ID,
        ownerUid: safeOwnerUid,
        ...fields,
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  } else {
    const existingData = existingSnap.data();
    const updatePayload: Record<string, unknown> = { ...fields };
    if (logoUrl === undefined && existingData.logoUrl !== undefined) {
      updatePayload.logoUrl = deleteField();
    }
    if (qrisImageUrl === undefined && existingData.qrisImageUrl !== undefined) {
      updatePayload.qrisImageUrl = deleteField();
    }
    try {
      await updateDoc(storeRef, updatePayload);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }
}

export async function syncProductsBatchToFirestore(
  products: Product[],
  ownerUid: string,
  staffUids: string[] = []
): Promise<void> {
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const actorUid = sanitizeFirestoreId(auth.currentUser?.uid || safeOwnerUid, 'usr');
  const boundedStaff = buildStaffUids(safeOwnerUid, [actorUid, ...staffUids]);

  const isBootstrapActor = isBootstrapAdminUser(auth.currentUser);
  const existingDocs = await (async () => {
    try {
      const q = isBootstrapActor
        ? collection(db, 'products')
        : query(collection(db, 'products'), where('staffUids', 'array-contains', actorUid));
      const snap = await getDocs(q);
      return new Set(snap.docs.map((d) => d.id));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'products');
    }
  })();

  const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];

  for (const product of products) {
    const productId = sanitizeFirestoreId(product.id, 'prod');
    const docRef = doc(db, 'products', productId);
    const image = compactImageForFirestore(product.image, 300000, false);
    const description = optionalClipString(product.description, 500);
    const color = optionalClipString(product.color, 30);

    const commonFields: Record<string, unknown> = {
      staffUids: boundedStaff,
      name: clipString(product.name?.trim() || 'Produk', 140),
      category: clipString(product.category?.trim() || 'Umum', 80),
      price: clampNumber(product.price, 0, 1000000000, 0),
      costPrice: clampNumber(product.costPrice, 0, 1000000000, 0),
      stock: Math.floor(clampNumber(product.stock, 0, 1000000, 0)),
      sku: clipString(product.sku?.trim() || productId, 60),
      updatedAt: serverTimestamp(),
    };
    if (image !== undefined) commonFields.image = image;
    if (description !== undefined) commonFields.description = description;
    if (color !== undefined) commonFields.color = color;

    if (existingDocs.has(productId)) {
      ops.push((batch) =>
        batch.update(docRef, {
          ...commonFields,
          ...(image === undefined ? { image: deleteField() } : {}),
        })
      );
    } else {
      ops.push((batch) =>
        batch.set(docRef, {
          id: productId,
          ownerUid: actorUid,
          ...commonFields,
          createdAt: serverTimestamp(),
        })
      );
    }
  }

  // Delete products removed from catalog
  const currentIds = new Set(products.map((p) => sanitizeFirestoreId(p.id, 'prod')));
  for (const existingId of existingDocs) {
    if (!currentIds.has(existingId)) {
      ops.push((batch) => batch.delete(doc(db, 'products', existingId)));
    }
  }

  for (let i = 0; i < ops.length; i += 400) {
    const chunk = ops.slice(i, i + 400);
    const batch = writeBatch(db);
    chunk.forEach((apply) => apply(batch));
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'products');
    }
  }
}

/**
 * Allows both Cashiers and Masters to persist stock decrements atomically upon checkout.
 * Updates only `stock` and `updatedAt`, satisfying tier-2 product update rules.
 */
export async function decrementProductsStockInFirestore(
  items: Array<{ productId: string; newStock: number }>
): Promise<void> {
  if (items.length === 0) return;

  const batch = writeBatch(db);
  for (const item of items) {
    const productId = sanitizeFirestoreId(item.productId, 'prod');
    batch.update(doc(db, 'products', productId), {
      stock: Math.max(0, Math.floor(clampNumber(item.newStock, 0, 1000000, 0))),
      updatedAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, 'products');
  }
}

export async function savePosOrderToFirestore(
  order: Order,
  ownerUid: string,
  cashierUid: string,
  staffUids: string[] = []
): Promise<void> {
  const orderId = sanitizeFirestoreId(order.id, 'ORD');
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const safeCashierUid = sanitizeFirestoreId(cashierUid, 'usr');
  const boundedStaff = buildStaffUids(safeOwnerUid, [safeCashierUid, ...staffUids]);
  const orderRef = doc(db, 'posOrders', orderId);
  const path = `posOrders/${orderId}`;

  const customerName = optionalClipString(order.customerName, 120);
  const tableNumber = optionalClipString(order.tableNumber, 40);
  const notes = optionalClipString(order.notes, 500);

  const headerDoc: Record<string, unknown> = {
    id: orderId,
    ownerUid: safeOwnerUid,
    cashierUid: safeCashierUid,
    staffUids: boundedStaff,
    orderNumber: clampNumber(order.orderNumber, 0, 10000000, 1),
    timestamp: clipString(order.timestamp || new Date().toISOString(), 64),
    cashierName: clipString(order.cashierName || 'Kasir', 100),
    orderType: order.orderType,
    itemCount: clampNumber(order.items.length, 1, 1000, 1),
    subtotal: clampNumber(order.subtotal, 0, 10000000000, 0),
    discount: clampNumber(order.discount, 0, 10000000000, 0),
    taxRate: clampNumber(order.taxRate, 0, 1, 0),
    taxAmount: clampNumber(order.taxAmount, 0, 10000000000, 0),
    serviceChargeRate: clampNumber(order.serviceChargeRate, 0, 1, 0),
    serviceChargeAmount: clampNumber(order.serviceChargeAmount, 0, 10000000000, 0),
    total: clampNumber(order.total, 0, 10000000000, 0),
    paymentMethod: order.paymentMethod,
    amountPaid: clampNumber(order.amountPaid, 0, 10000000000, 0),
    change: clampNumber(order.change, 0, 10000000000, 0),
    status: order.status,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  if (order.discountPercent !== undefined) {
    headerDoc.discountPercent = clampNumber(order.discountPercent, 0, 100, 0);
  }
  if (customerName !== undefined) headerDoc.customerName = customerName;
  if (tableNumber !== undefined) headerDoc.tableNumber = tableNumber;
  if (notes !== undefined) headerDoc.notes = notes;

  const batch = writeBatch(db);
  batch.set(orderRef, headerDoc);

  order.items.forEach((item, index) => {
    const itemId = `item-${index + 1}-${sanitizeFirestoreId(item.product.id, 'p')}`.slice(0, 128);
    const itemRef = doc(db, 'posOrders', orderId, 'items', itemId);
    const itemPayload: Record<string, unknown> = {
      id: itemId,
      orderId,
      ownerUid: safeOwnerUid,
      cashierUid: safeCashierUid,
      staffUids: boundedStaff,
      productId: sanitizeFirestoreId(item.product.id, 'prod'),
      productName: clipString(item.product.name || 'Produk', 140),
      productCategory: clipString(item.product.category || 'Umum', 80),
      productSku: clipString(item.product.sku || 'SKU', 60),
      unitPrice: clampNumber(item.product.price, 0, 1000000000, 0),
      costPrice: clampNumber(item.product.costPrice, 0, 1000000000, 0),
      quantity: clampNumber(item.quantity, 1, 10000, 1),
      discount: clampNumber(item.discount, 0, 1000000000, 0),
      lineTotal: clampNumber(
        item.product.price * item.quantity - (item.discount || 0),
        0,
        10000000000,
        0
      ),
      createdAt: serverTimestamp(),
    };
    const itemNote = optionalClipString(item.note, 300);
    if (itemNote !== undefined) itemPayload.note = itemNote;
    batch.set(itemRef, itemPayload);
  });

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

/**
 * Persists a batch of orders from Master (e.g. initial seed, backup restore, or data reset)
 * into Firestore so Cashiers immediately stay balanced with Master.
 */
export async function syncOrdersBatchToFirestore(
  orders: Order[],
  ownerUid: string,
  staffUids: string[] = [],
  replaceMissing = false
): Promise<void> {
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const actorUid = sanitizeFirestoreId(auth.currentUser?.uid || safeOwnerUid, 'usr');
  const isBootstrapActor = isBootstrapAdminUser(auth.currentUser);

  const existingOrderIds = await (async () => {
    try {
      const q = isBootstrapActor
        ? collection(db, 'posOrders')
        : query(collection(db, 'posOrders'), where('staffUids', 'array-contains', actorUid));
      const snap = await getDocs(q);
      return new Set(snap.docs.map((d) => d.id));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'posOrders');
    }
  })();

  const targetIds = new Set<string>();
  for (const order of orders) {
    const orderId = sanitizeFirestoreId(order.id, 'ORD');
    targetIds.add(orderId);
    if (!existingOrderIds.has(orderId)) {
      await savePosOrderToFirestore(order, safeOwnerUid, actorUid, staffUids);
    }
  }

  if (replaceMissing) {
    for (const existingId of existingOrderIds) {
      if (!targetIds.has(existingId)) {
        await deletePosOrderFromFirestore(existingId);
      }
    }
  }
}

export async function updatePosOrderStatusInFirestore(
  orderId: string,
  status: 'completed' | 'cancelled' | 'refunded',
  notes?: string
): Promise<void> {
  const safeId = sanitizeFirestoreId(orderId, 'ORD');
  const path = `posOrders/${safeId}`;
  const payload: Record<string, unknown> = {
    status,
    updatedAt: serverTimestamp(),
  };
  const safeNotes = optionalClipString(notes, 500);
  if (safeNotes !== undefined) {
    payload.notes = safeNotes;
  }

  try {
    await updateDoc(doc(db, 'posOrders', safeId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deletePosOrderFromFirestore(orderId: string): Promise<void> {
  const safeId = sanitizeFirestoreId(orderId, 'ORD');
  const path = `posOrders/${safeId}`;
  const currentUser = auth.currentUser;
  const isBootstrap = isBootstrapAdminUser(currentUser);
  try {
    const itemsQuery =
      isBootstrap || !currentUser
        ? collection(db, 'posOrders', safeId, 'items')
        : query(
            collection(db, 'posOrders', safeId, 'items'),
            where('staffUids', 'array-contains', currentUser.uid)
          );
    const itemsSnap = await getDocs(itemsQuery);
    const batch = writeBatch(db);
    itemsSnap.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(doc(db, 'posOrders', safeId));
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export function subscribeStoreProfile(
  _uid: string,
  _isBootstrap: boolean,
  onStoreData: (
    storeData: Partial<StoreProfile> & { ownerUid?: string; staffUids?: string[] }
  ) => void
): () => void {
  const storeRef = doc(db, 'stores', DEFAULT_STORE_DOC_ID);
  return onSnapshot(
    storeRef,
    (snap) => {
      if (!snap.exists()) return;
      const d = snap.data();
      onStoreData({
        ownerUid: d.ownerUid,
        staffUids: Array.isArray(d.staffUids) ? (d.staffUids as string[]) : undefined,
        storeName: d.storeName,
        tagline: d.tagline,
        address: d.address,
        phone: d.phone,
        instagram: d.instagram,
        wifiName: d.wifiName,
        wifiPassword: d.wifiPassword,
        footerNote: d.footerNote,
        logoUrl: sanitizeSafeImageUrl(d.logoUrl, { allowPresetSvg: true, maxLength: 350000 }),
        qrisImageUrl: sanitizeSafeImageUrl(d.qrisImageUrl, { allowPresetSvg: false, maxLength: 350000 }),
        qrisMerchantName: d.qrisMerchantName,
        qrisNmid: d.qrisNmid,
        enableTax: d.enableTax,
        taxPercentage: d.taxPercentage,
        enableServiceCharge: d.enableServiceCharge,
        serviceChargePercentage: d.serviceChargePercentage,
        lowStockThreshold: d.lowStockThreshold,
        currency: d.currency,
        receiptTexts: sanitizeReceiptTexts(d.receiptTexts),
      });
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, `stores/${DEFAULT_STORE_DOC_ID}`);
    }
  );
}

export function subscribeProducts(
  uid: string,
  isBootstrap: boolean,
  onProductsData: (products: Product[], isFromCache: boolean) => void
): () => void {
  const q = isBootstrap
    ? collection(db, 'products')
    : query(collection(db, 'products'), where('staffUids', 'array-contains', uid));

  return onSnapshot(
    q,
    (snapshot) => {
      const list: Product[] = snapshot.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          id: d.id || docSnap.id,
          name: d.name,
          category: d.category,
          price: Number(d.price) || 0,
          costPrice: Number(d.costPrice) || 0,
          stock: Number(d.stock) || 0,
          sku: d.sku || docSnap.id,
          image: sanitizeSafeImageUrl(d.image, { allowPresetSvg: false, maxLength: 300000 }),
          description: d.description,
          color: d.color,
        };
      });
      onProductsData(list, snapshot.metadata.fromCache);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'products');
    }
  );
}

export function subscribePosOrders(
  uid: string,
  isBootstrap: boolean,
  _isMaster: boolean,
  onOrdersData: (orders: Order[], removedOrderIds: string[], isFromCache: boolean) => void
): () => void {
  // Both Master and Cashiers share store transactions via staffUids so balances & history always match
  const q = isBootstrap
    ? collection(db, 'posOrders')
    : query(collection(db, 'posOrders'), where('staffUids', 'array-contains', uid));

  return onSnapshot(
    q,
    async (snapshot) => {
      const removedIds = snapshot
        .docChanges()
        .filter((change) => change.type === 'removed')
        .map((change) => change.doc.id);

      const hydrated: Order[] = await Promise.all(
        snapshot.docs.map(async (orderDoc) => {
          const d = orderDoc.data();
          let items: CartItem[] = [];
          try {
            const itemsQuery = isBootstrap
              ? collection(db, 'posOrders', orderDoc.id, 'items')
              : query(
                  collection(db, 'posOrders', orderDoc.id, 'items'),
                  where('staffUids', 'array-contains', uid)
                );
            const itemsSnap = await getDocs(itemsQuery);
            items = itemsSnap.docs.map((itemDoc) => {
              const idata = itemDoc.data();
              return {
                product: {
                  id: idata.productId,
                  name: idata.productName,
                  category: idata.productCategory,
                  sku: idata.productSku,
                  price: Number(idata.unitPrice) || 0,
                  costPrice: Number(idata.costPrice) || 0,
                  stock: 0,
                },
                quantity: Number(idata.quantity) || 1,
                discount: Number(idata.discount) || 0,
                note: idata.note,
              };
            });
          } catch (err) {
            handleFirestoreError(
              err,
              OperationType.LIST,
              `posOrders/${orderDoc.id}/items`
            );
          }

          return {
            id: d.id || orderDoc.id,
            orderNumber: Number(d.orderNumber) || 1,
            timestamp: d.timestamp,
            cashierName: d.cashierName || 'Kasir',
            customerName: d.customerName,
            tableNumber: d.tableNumber,
            orderType: d.orderType || 'dine_in',
            items,
            subtotal: Number(d.subtotal) || 0,
            discount: Number(d.discount) || 0,
            discountPercent: d.discountPercent !== undefined ? Number(d.discountPercent) : undefined,
            taxRate: Number(d.taxRate) || 0,
            taxAmount: Number(d.taxAmount) || 0,
            serviceChargeRate: Number(d.serviceChargeRate) || 0,
            serviceChargeAmount: Number(d.serviceChargeAmount) || 0,
            total: Number(d.total) || 0,
            paymentMethod: d.paymentMethod || 'cash',
            amountPaid: Number(d.amountPaid) || 0,
            change: Number(d.change) || 0,
            status: d.status || 'completed',
            notes: d.notes,
          };
        })
      );

      hydrated.sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
      onOrdersData(hydrated, removedIds, snapshot.metadata.fromCache);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'posOrders');
    }
  );
}

export function subscribeManagedUsers(
  isBootstrap: boolean,
  onUsersData: (users: AppUser[]) => void
): () => void {
  if (!isBootstrap) {
    return () => {};
  }
  return onSnapshot(
    collection(db, 'users'),
    (snapshot) => {
      const list: AppUser[] = snapshot.docs.map((dSnap) => {
        const d = dSnap.data();
        return {
          id: d.uid || dSnap.id,
          name: clipString(d.displayName || 'Pengguna', 100),
          email: clipString(d.email || '', 200),
          role: d.role === 'master' ? 'master' : 'cashier',
          phone: optionalClipString(d.phone, 32),
          isActive: d.isActive !== false,
          createdAt:
            d.createdAt instanceof Timestamp
              ? d.createdAt.toDate().toISOString()
              : new Date().toISOString(),
          lastLogin:
            d.lastLoginAt instanceof Timestamp
              ? d.lastLoginAt.toDate().toISOString()
              : undefined,
        };
      });
      onUsersData(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'users');
    }
  );
}

export async function updateManagedUserRoleOrStatus(
  targetUid: string,
  updates: { role?: UserRole; isActive?: boolean; displayName?: string; phone?: string },
  adminUid: string
): Promise<void> {
  const safeTarget = sanitizeFirestoreId(targetUid, 'usr');
  const path = `users/${safeTarget}`;
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (updates.role !== undefined) payload.role = updates.role;
  if (updates.isActive !== undefined) payload.isActive = updates.isActive;
  if (updates.displayName !== undefined) payload.displayName = clipString(updates.displayName, 100);
  if (updates.phone !== undefined) payload.phone = clipString(updates.phone, 32);

  try {
    await updateDoc(doc(db, 'users', safeTarget), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }

  if (updates.role === 'master') {
    const userSnap = await getDoc(doc(db, 'users', safeTarget)).catch((err) =>
      handleFirestoreError(err, OperationType.GET, path)
    );
    const email = userSnap.data()?.email || `${safeTarget}@kasirku.local`;
    try {
      await setDoc(doc(db, 'admins', safeTarget), {
        uid: safeTarget,
        email: clipString(email, 200),
        assignedBy: sanitizeFirestoreId(adminUid, 'usr'),
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `admins/${safeTarget}`);
    }
  } else if (updates.role === 'cashier') {
    try {
      await deleteDoc(doc(db, 'admins', safeTarget));
    } catch {
      // Ignore if admin doc does not exist
    }
  }
}

export interface RegisterStaffInput {
  displayName: string;
  email: string;
  password: string;
  phone?: string;
  role: UserRole;
  adminUid: string;
}

export interface RegisterStaffResult {
  user: AppUser;
  verificationEmailSent: boolean;
}

/**
 * Allows an authenticated Master/Owner to register a new Cashier (or Master)
 * in Firebase Auth using an isolated secondary Firebase App instance so the
 * active Master session is never signed out, then persists /users/{uid}.
 */
export async function registerStaffAccountByMaster(
  input: RegisterStaffInput
): Promise<RegisterStaffResult> {
  const cleanName = clipString(input.displayName.trim(), 100);
  const cleanEmail = clipString(input.email.trim().toLowerCase(), 200);
  const cleanPhone = optionalClipString(input.phone, 32);
  const role: UserRole = input.role === 'master' ? 'master' : 'cashier';
  const safeAdminUid = sanitizeFirestoreId(input.adminUid, 'usr');

  if (!cleanName) {
    throw new Error('validation/name-required');
  }
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error('auth/invalid-email');
  }
  if (!input.password || input.password.length < 6) {
    throw new Error('auth/weak-password');
  }

  const secondaryAppName = `kasirku-staff-creator-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const secondaryApp = initializeApp(firebaseConfig, secondaryAppName);
  const secondaryAuth = getAuth(secondaryApp);

  let newUid = '';
  let verificationEmailSent = false;

  try {
    let targetAuthUser: User;
    try {
      const credential = await createUserWithEmailAndPassword(
        secondaryAuth,
        cleanEmail,
        input.password
      );
      targetAuthUser = credential.user;
    } catch (createErr) {
      const errCode = (createErr as { code?: string })?.code || '';
      if (errCode === 'auth/email-already-in-use') {
        try {
          const recovered = await signInWithEmailAndPassword(
            secondaryAuth,
            cleanEmail,
            input.password
          );
          targetAuthUser = recovered.user;
        } catch {
          throw createErr;
        }
      } else {
        throw createErr;
      }
    }

    newUid = sanitizeFirestoreId(targetAuthUser.uid, 'usr');

    await updateProfile(targetAuthUser, { displayName: cleanName }).catch(() => {});

    if (!targetAuthUser.emailVerified) {
      try {
        await sendEmailVerification(targetAuthUser);
        verificationEmailSent = true;
      } catch {
        verificationEmailSent = false;
      }
    } else {
      verificationEmailSent = true;
    }
  } finally {
    await signOut(secondaryAuth).catch(() => {});
    await deleteApp(secondaryApp).catch(() => {});
  }

  // Remove any prior deletion/revocation marker if account is re-registered by Master
  try {
    await deleteDoc(doc(db, 'revokedUsers', newUid));
  } catch {
    // Ignore if no prior revocation marker exists
  }

  const userPayload: Record<string, unknown> = {
    uid: newUid,
    displayName: cleanName,
    email: cleanEmail,
    role,
    isActive: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (cleanPhone !== undefined) {
    userPayload.phone = cleanPhone;
  }

  try {
    await setDoc(doc(db, 'users', newUid), userPayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `users/${newUid}`);
  }

  if (role === 'master') {
    try {
      await setDoc(doc(db, 'admins', newUid), {
        uid: newUid,
        email: cleanEmail,
        assignedBy: safeAdminUid,
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `admins/${newUid}`);
    }
  } else {
    try {
      await deleteDoc(doc(db, 'admins', newUid));
    } catch {
      // Ignore if admin doc does not exist
    }
  }

  // Ensure default store & all products immediately include the new staff UID in staffUids
  await syncActiveStaffUidsToStoreAndProducts(safeAdminUid, [newUid]);

  return {
    user: {
      id: newUid,
      name: cleanName,
      email: cleanEmail,
      role,
      phone: cleanPhone,
      isActive: true,
      createdAt: new Date().toISOString(),
    },
    verificationEmailSent,
  };
}

/**
 * Deletes a Cashier or Owner (Master) user record atomically from /users and /admins,
 * records a /revokedUsers/{uid} marker so the account cannot auto-recreate itself,
 * and prunes the deleted UID from all store/product/order/closing staffUids lists.
 */
export async function deleteManagedUserByMaster(
  targetUid: string,
  adminUid: string,
  ownerUid?: string,
  remainingActiveStaffUids: string[] = []
): Promise<void> {
  const safeTarget = sanitizeFirestoreId(targetUid, 'usr');
  const safeAdmin = sanitizeFirestoreId(adminUid, 'usr');

  if (safeTarget === safeAdmin) {
    throw new Error('validation/cannot-delete-self');
  }

  const batch = writeBatch(db);
  batch.set(doc(db, 'revokedUsers', safeTarget), {
    uid: safeTarget,
    revokedBy: safeAdmin,
    revokedAt: serverTimestamp(),
  });
  batch.delete(doc(db, 'admins', safeTarget));
  batch.delete(doc(db, 'users', safeTarget));

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${safeTarget}`);
  }

  const filteredStaff = remainingActiveStaffUids.filter((id) => id !== safeTarget);
  await syncActiveStaffUidsToStoreAndProducts(ownerUid || safeAdmin, filteredStaff, {
    pruneRemoved: true,
  });
}

function staffListsDiffer(current: string[], desired: string[]): boolean {
  if (current.length !== desired.length) return true;
  const currentSet = new Set(current);
  return desired.some((u) => !currentSet.has(u));
}

export async function syncActiveStaffUidsToStoreAndProducts(
  ownerUid: string,
  staffUids: string[],
  options: { pruneRemoved?: boolean } = {}
): Promise<void> {
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const actorUid = sanitizeFirestoreId(auth.currentUser?.uid || safeOwnerUid, 'usr');
  const isBootstrapActor = isBootstrapAdminUser(auth.currentUser);
  const pruneRemoved = Boolean(options.pruneRemoved);

  try {
    const storeRef = doc(db, 'stores', DEFAULT_STORE_DOC_ID);
    const storeSnap = await getDoc(storeRef);
    let resolvedOwnerUid = safeOwnerUid;
    let existingStoreStaff: string[] = [];
    if (storeSnap.exists()) {
      const storeData = storeSnap.data();
      resolvedOwnerUid = sanitizeFirestoreId(storeData.ownerUid || safeOwnerUid, 'usr');
      existingStoreStaff = Array.isArray(storeData.staffUids)
        ? (storeData.staffUids as string[])
        : [];
      const desiredStoreStaff = pruneRemoved
        ? buildStaffUids(resolvedOwnerUid, [actorUid, ...staffUids])
        : buildStaffUids(resolvedOwnerUid, [...staffUids, ...existingStoreStaff]);
      if (staffListsDiffer(existingStoreStaff, desiredStoreStaff)) {
        await updateDoc(storeRef, {
          staffUids: desiredStoreStaff,
          updatedAt: serverTimestamp(),
        });
      }
    }

    const desiredStaff = pruneRemoved
      ? buildStaffUids(resolvedOwnerUid, [actorUid, ...staffUids])
      : buildStaffUids(resolvedOwnerUid, [actorUid, ...staffUids, ...existingStoreStaff]);

    // 1. Sync products staffUids
    const prodQuery = isBootstrapActor
      ? collection(db, 'products')
      : query(collection(db, 'products'), where('staffUids', 'array-contains', actorUid));
    const prodSnap = await getDocs(prodQuery);
    const productsNeedingUpdate = prodSnap.docs.filter((d) => {
      const cur = Array.isArray(d.data().staffUids) ? (d.data().staffUids as string[]) : [];
      return pruneRemoved
        ? staffListsDiffer(cur, desiredStaff)
        : desiredStaff.some((u) => !cur.includes(u));
    });

    for (let i = 0; i < productsNeedingUpdate.length; i += 400) {
      const chunk = productsNeedingUpdate.slice(i, i + 400);
      const batch = writeBatch(db);
      for (const d of chunk) {
        batch.update(d.ref, {
          staffUids: desiredStaff,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }

    // 2. Sync posOrders & their items subcollections so Cashiers balance 100% with Master
    const ordersQuery = isBootstrapActor
      ? collection(db, 'posOrders')
      : query(collection(db, 'posOrders'), where('staffUids', 'array-contains', actorUid));
    const ordersSnap = await getDocs(ordersQuery);
    const orderDocsNeedingUpdate = ordersSnap.docs.filter((d) => {
      const data = d.data();
      const cur = Array.isArray(data.staffUids) ? (data.staffUids as string[]) : [];
      const target = pruneRemoved
        ? desiredStaff
        : buildStaffUids(resolvedOwnerUid, [
            typeof data.cashierUid === 'string' ? data.cashierUid : actorUid,
            ...desiredStaff,
          ]);
      return pruneRemoved
        ? staffListsDiffer(cur, target)
        : target.some((u) => !cur.includes(u));
    });

    for (let i = 0; i < orderDocsNeedingUpdate.length; i += 400) {
      const chunk = orderDocsNeedingUpdate.slice(i, i + 400);
      const batch = writeBatch(db);
      for (const d of chunk) {
        const data = d.data();
        const target = pruneRemoved
          ? desiredStaff
          : buildStaffUids(resolvedOwnerUid, [
              typeof data.cashierUid === 'string' ? data.cashierUid : actorUid,
              ...desiredStaff,
            ]);
        batch.update(d.ref, {
          staffUids: target,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }

    // Sync items subcollections for orders whose staffUids updated
    for (const orderDoc of orderDocsNeedingUpdate) {
      const orderData = orderDoc.data();
      const target = pruneRemoved
        ? desiredStaff
        : buildStaffUids(resolvedOwnerUid, [
            typeof orderData.cashierUid === 'string' ? orderData.cashierUid : actorUid,
            ...desiredStaff,
          ]);
      const itemsSnap = await getDocs(collection(db, 'posOrders', orderDoc.id, 'items'));
      const itemsNeedingUpdate = itemsSnap.docs.filter((itemDoc) => {
        const cur = Array.isArray(itemDoc.data().staffUids)
          ? (itemDoc.data().staffUids as string[])
          : [];
        return pruneRemoved
          ? staffListsDiffer(cur, target)
          : target.some((u) => !cur.includes(u));
      });
      for (let i = 0; i < itemsNeedingUpdate.length; i += 400) {
        const chunk = itemsNeedingUpdate.slice(i, i + 400);
        const batch = writeBatch(db);
        for (const itemDoc of chunk) {
          batch.update(itemDoc.ref, { staffUids: target });
        }
        await batch.commit();
      }
    }

    // 3. Sync cashierClosings staffUids so closing archive & daily reconciliation balance
    const closingsQuery = isBootstrapActor
      ? collection(db, 'cashierClosings')
      : query(collection(db, 'cashierClosings'), where('staffUids', 'array-contains', actorUid));
    const closingsSnap = await getDocs(closingsQuery);
    const closingsNeedingUpdate = closingsSnap.docs.filter((d) => {
      const data = d.data();
      const cur = Array.isArray(data.staffUids) ? (data.staffUids as string[]) : [];
      const target = pruneRemoved
        ? desiredStaff
        : buildStaffUids(resolvedOwnerUid, [
            typeof data.cashierUid === 'string' ? data.cashierUid : actorUid,
            ...desiredStaff,
          ]);
      return pruneRemoved
        ? staffListsDiffer(cur, target)
        : target.some((u) => !cur.includes(u));
    });

    for (let i = 0; i < closingsNeedingUpdate.length; i += 400) {
      const chunk = closingsNeedingUpdate.slice(i, i + 400);
      const batch = writeBatch(db);
      for (const d of chunk) {
        const data = d.data();
        const target = pruneRemoved
          ? desiredStaff
          : buildStaffUids(resolvedOwnerUid, [
              typeof data.cashierUid === 'string' ? data.cashierUid : actorUid,
              ...desiredStaff,
            ]);
        batch.update(d.ref, {
          staffUids: target,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
  } catch {
    // Best-effort background sync
  }
}

export async function saveCashierClosingToFirestore(
  closing: CashierClosing,
  ownerUid: string,
  cashierUid: string,
  staffUids: string[]
): Promise<void> {
  const closingId = sanitizeFirestoreId(closing.id, 'CLS');
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const safeCashierUid = sanitizeFirestoreId(cashierUid, 'usr');
  const boundedStaff = buildStaffUids(safeOwnerUid, [safeCashierUid, ...staffUids]);
  const path = `cashierClosings/${closingId}`;

  const dateVal = /^\d{4}-\d{2}-\d{2}$/.test(closing.date)
    ? closing.date
    : new Date().toISOString().slice(0, 10);

  const payload: Record<string, unknown> = {
    id: closingId,
    ownerUid: safeOwnerUid,
    cashierUid: safeCashierUid,
    staffUids: boundedStaff,
    date: dateVal,
    closedAt: clipString(closing.closedAt || new Date().toISOString(), 64),
    cashierName: clipString(closing.cashierName || 'Kasir', 100),
    openingCash: clampNumber(closing.openingCash, 0, 10000000000, 0),
    cashOut: clampNumber(closing.cashOut, 0, 10000000000, 0),
    systemCashSales: clampNumber(closing.systemCashSales, 0, 10000000000, 0),
    systemNonCashSales: clampNumber(closing.systemNonCashSales, 0, 10000000000, 0),
    qrisSales: clampNumber(closing.qrisSales, 0, 10000000000, 0),
    transferSales: clampNumber(closing.transferSales, 0, 10000000000, 0),
    cardSales: clampNumber(closing.cardSales, 0, 10000000000, 0),
    totalSales: clampNumber(closing.totalSales, 0, 10000000000, 0),
    totalDiscounts: clampNumber(closing.totalDiscounts, 0, 10000000000, 0),
    totalTax: clampNumber(closing.totalTax, 0, 10000000000, 0),
    totalServiceCharge: clampNumber(closing.totalServiceCharge, 0, 10000000000, 0),
    totalTransactions: clampNumber(closing.totalTransactions, 0, 1000000, 0),
    totalItemsSold: clampNumber(closing.totalItemsSold, 0, 1000000, 0),
    expectedCash: clampNumber(closing.expectedCash, -10000000000, 10000000000, 0),
    actualCash: clampNumber(closing.actualCash, 0, 10000000000, 0),
    cashDifference: clampNumber(closing.cashDifference, -10000000000, 10000000000, 0),
    status: 'closed',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const shiftLabel = optionalClipString(closing.shiftLabel, 60);
  const cashOutNote = optionalClipString(closing.cashOutNote, 200);
  const notes = optionalClipString(closing.notes, 500);
  if (shiftLabel !== undefined) payload.shiftLabel = shiftLabel;
  if (cashOutNote !== undefined) payload.cashOutNote = cashOutNote;
  if (notes !== undefined) payload.notes = notes;

  try {
    await setDoc(doc(db, 'cashierClosings', closingId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function deleteCashierClosingFromFirestore(closingId: string): Promise<void> {
  const safeId = sanitizeFirestoreId(closingId, 'CLS');
  const path = `cashierClosings/${safeId}`;
  try {
    await deleteDoc(doc(db, 'cashierClosings', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export function subscribeCashierClosings(
  uid: string,
  isBootstrap: boolean,
  _isMaster: boolean,
  onClosingsData: (closings: CashierClosing[], removedClosingIds: string[], isFromCache: boolean) => void
): () => void {
  // Both Master and Cashiers share store closings via staffUids so closing archive always matches
  const q = isBootstrap
    ? collection(db, 'cashierClosings')
    : query(collection(db, 'cashierClosings'), where('staffUids', 'array-contains', uid));

  return onSnapshot(
    q,
    (snapshot) => {
      const removedIds = snapshot
        .docChanges()
        .filter((change) => change.type === 'removed')
        .map((change) => change.doc.id);

      const list: CashierClosing[] = snapshot.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          id: d.id || docSnap.id,
          date: d.date || new Date().toISOString().slice(0, 10),
          closedAt: d.closedAt || new Date().toISOString(),
          cashierUid: d.cashierUid,
          cashierName: d.cashierName || 'Kasir',
          shiftLabel: d.shiftLabel,
          openingCash: Number(d.openingCash) || 0,
          cashOut: Number(d.cashOut) || 0,
          cashOutNote: d.cashOutNote,
          systemCashSales: Number(d.systemCashSales) || 0,
          systemNonCashSales: Number(d.systemNonCashSales) || 0,
          qrisSales: Number(d.qrisSales) || 0,
          transferSales: Number(d.transferSales) || 0,
          cardSales: Number(d.cardSales) || 0,
          totalSales: Number(d.totalSales) || 0,
          totalDiscounts: Number(d.totalDiscounts) || 0,
          totalTax: Number(d.totalTax) || 0,
          totalServiceCharge: Number(d.totalServiceCharge) || 0,
          totalTransactions: Number(d.totalTransactions) || 0,
          totalItemsSold: Number(d.totalItemsSold) || 0,
          expectedCash: Number(d.expectedCash) || 0,
          actualCash: Number(d.actualCash) || 0,
          cashDifference: Number(d.cashDifference) || 0,
          notes: d.notes,
          status: 'closed',
        };
      });

      list.sort(
        (a, b) => new Date(b.closedAt).getTime() - new Date(a.closedAt).getTime()
      );
      onClosingsData(list, removedIds, snapshot.metadata.fromCache);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'cashierClosings');
    }
  );
}
