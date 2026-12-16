import { HttpClient } from '@angular/common/http';
import { environment } from '../../../environments/environment';
import { Component, inject, signal, OnInit, OnDestroy } from '@angular/core';
import { BrowseFilterService } from '../../services/browse-filter.service';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, ActivatedRoute } from '@angular/router';
import { ItemsService, RentalItem } from '../../services/items.service';
import { AuthService } from '../../services/auth.service';
import { CurrencyService } from '../../services/currency.service';

export interface FilterOptions {
  category: string;
  priceMin: number;
  priceMax: number;
  location: string;
  radius: number;
  availability: 'available' | 'all';
  latitude?: number;
  longitude?: number;
}

const CLOUDINARY_UPLOAD_PATTERN =
  /^(https?:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(v\d+\/)/i;

@Component({
  selector: 'app-items-browse',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './items-browse.component.html',
  styleUrls: ['./items-browse.component.scss'],
})
export class ItemsBrowseComponent implements OnInit, OnDestroy {
  private readonly currencyService = inject(CurrencyService);
  // Cache for geocoded addresses
  private geocodeCache: { [address: string]: { latitude: number; longitude: number } | null } = {};
  private http = inject(HttpClient);
  private browseFilterService = inject(BrowseFilterService);
  private itemsService = inject(ItemsService);
  protected authService = inject(AuthService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);

  // Search timeout for debouncing
  private searchTimeout: any;

  // Signals for reactive state management
  items = signal<RentalItem[]>([]);
  loading = signal(false);
  loadError = signal<string | null>(null);
  searchQuery = '';
  totalItems = signal(0);
  currentPage = signal(1);
  itemsPerPage = 12;

  // Filter options
  filters = signal<FilterOptions>({
    category: '',
    priceMin: 0,
    priceMax: 1000,
    location: '',
    radius: 50,
    availability: 'available',
  });

  // Categories for filter dropdown
  categories = signal<string[]>(['All Categories']);

  // Sort options
  sortOptions = [
    { value: 'distance_asc', label: 'Closest to You' },
    { value: 'price_asc', label: 'Price: Low to High' },
    { value: 'price_desc', label: 'Price: High to Low' },
    { value: 'created_desc', label: 'Newest First' },
    { value: 'created_asc', label: 'Oldest First' },
    { value: 'rating_desc', label: 'Highest Rated' },
  ];

  currentSort = signal('distance_asc');
  locationStatus = signal<'pending' | 'granted' | 'denied' | 'unavailable'>('pending');
  userLocation: { latitude: number; longitude: number } | null = null;
  // (Removed duplicate geocodeCache and http declarations)

  async ngOnInit() {
    // Request location before the first item load so the default distance sort is real.
    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          const lat = position.coords.latitude;
          const lon = position.coords.longitude;

          // Validate coordinates: reject (0,0) or coordinates in the ocean/invalid areas.
          // The most common invalid return from browsers is (0,0) in the Atlantic Ocean.
          // We accept any coordinate that is clearly not a default/invalid value.
          const isValidCoord = (v: number) => !isNaN(v) && isFinite(v) && Math.abs(v) > 0.01;
          const isReasonable = (lat: number, lon: number) => {
            // Reject NaN, Infinity, or coordinates too close to (0,0)
            if (!isValidCoord(lat) || !isValidCoord(lon)) return false;
            // Geolocation validity ranges: lat -90..90, lon -180..180
            if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
            // Reject the "null island" default zone (within ~1° of 0,0)
            // This catches browsers that return (0,0) or near-zero defaults
            if (Math.abs(lat) < 1 && Math.abs(lon) < 1) return false;
            // Accept everything else — works for USA, Europe, SA, anywhere
            return true;
          };

          if (!isReasonable(lat, lon)) {
            // Coordinates look invalid (e.g., 0,0 or ocean default) — treat as denied
            console.warn('Geolocation returned invalid coordinates:', { lat, lon });
            this.locationStatus.set('unavailable');
            this.currentSort.set('created_desc');
            this.loadItems();
            return;
          }

          this.userLocation = { latitude: lat, longitude: lon };
          // Set filters for location-based search
          this.filters.update((filters) => ({
            ...filters,
            latitude: this.userLocation!.latitude,
            longitude: this.userLocation!.longitude,
          }));
          this.locationStatus.set('granted');
          this.currentSort.set('distance_asc');
          this.loadItems();
        },
        (error) => {
          this.locationStatus.set(
            error.code === error.PERMISSION_DENIED ? 'denied' : 'unavailable',
          );
          this.currentSort.set('created_desc');
          this.loadItems();
        },
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
      );
    } else {
      this.locationStatus.set('unavailable');
      this.currentSort.set('created_desc');
      this.loadItems();
    }
    // Read query parameters from URL
    this.route.queryParams.subscribe((params) => {
      if (params['search']) {
        this.searchQuery = params['search'];
      }
      if (params['location']) {
        this.filters.update((filters) => ({
          ...filters,
          location: params['location'],
        }));
      }
    });
    // Check for selected category from landing page
    const selectedCategory = this.browseFilterService.selectedCategory();
    if (selectedCategory) {
      this.filters.update((filters) => ({ ...filters, category: selectedCategory }));
      this.browseFilterService.clearCategory();
    }
    this.loadCategories();
  }

  ngOnDestroy() {
    // Clean up any pending search timeout
    if (this.searchTimeout) {
      clearTimeout(this.searchTimeout);
    }
  }

  private loadCategories() {
    // Load categories from the items service for dynamic categories
    this.itemsService.getCategories().subscribe({
      next: (categories) => {
        this.categories.set(['All Categories', ...categories]);
      },
      error: (error) => {
        console.log('Using default categories due to error:', error);
        // Keep default categories if API fails
      },
    });
  }

  async loadItems() {
    this.loading.set(true);
    this.loadError.set(null);
    try {
      if (this.userLocation) {
        const filterState = this.filters();
        const selectedSort = this.getSortField();
        this.itemsService
          .searchItems({
            query: this.searchQuery || undefined,
            category:
              filterState.category &&
              filterState.category.trim() &&
              filterState.category !== 'All Categories'
                ? filterState.category
                : undefined,
            minPrice: filterState.priceMin > 0 ? filterState.priceMin : undefined,
            maxPrice: filterState.priceMax < 1000 ? filterState.priceMax : undefined,
            latitude: this.userLocation.latitude,
            longitude: this.userLocation.longitude,
            radius: filterState.radius,
            includeAll: true,
            location: filterState.location.trim() || undefined,
            isAvailable: filterState.availability === 'available',
            sortBy: selectedSort === 'created' ? 'newest' : selectedSort,
            sortOrder: this.getSortOrder(),
            limit: this.itemsPerPage,
            offset: (this.currentPage() - 1) * this.itemsPerPage,
          })
          .subscribe({
            next: (response) => {
              this.items.set(response.items);
              this.totalItems.set(response.total);
              this.loading.set(false);
            },
            error: (error) => {
              console.error('Error loading nearby items:', error);
              this.loadError.set('Listings could not be loaded. Check your connection and try again.');
              this.loading.set(false);
            },
          });
        return;
      }

      const filterState = this.filters();
      const selectedCategory = filterState.category.trim();
      this.itemsService
        .searchItemsWithoutLocation(
          {
            query: this.searchQuery.trim() || undefined,
            category:
              selectedCategory && selectedCategory !== 'All Categories'
                ? selectedCategory
                : undefined,
            minPrice: filterState.priceMin > 0 ? filterState.priceMin : undefined,
            maxPrice: filterState.priceMax < 1000 ? filterState.priceMax : undefined,
            location: filterState.location.trim() || undefined,
            sortBy:
              this.getSortField() === 'price'
                ? 'price'
                : this.getSortField() === 'rating'
                  ? 'rating'
                  : 'newest',
            sortOrder: this.getSortOrder(),
          },
          this.currentPage(),
          this.itemsPerPage,
        )
        .subscribe({
          next: (response) => {
            this.items.set(response.items);
            this.totalItems.set(response.total);
            this.loading.set(false);
          },
          error: (error) => {
            console.error('Error loading items:', error);
            this.loadError.set('Listings could not be loaded. Check your connection and try again.');
            this.loading.set(false);
          },
        });
    } catch (error) {
      console.error('Error loading items:', error);
      this.loadError.set('Listings could not be loaded. Check your connection and try again.');
      this.loading.set(false);
    }
  }

  private fallbackToGetAllItems() {
    this.itemsService.getAllItems().subscribe({
      next: (items) => {
        const sortedItems = this.applySorting(items);
        const startIndex = (this.currentPage() - 1) * this.itemsPerPage;
        const paginatedItems = sortedItems.slice(startIndex, startIndex + this.itemsPerPage);

        this.items.set(paginatedItems);
        this.totalItems.set(sortedItems.length);
        this.loading.set(false);
      },
      error: (fallbackError) => {
        console.error('Error loading fallback items:', fallbackError);
        this.loadError.set('Listings could not be loaded. Check your connection and try again.');
        this.loading.set(false);
      },
    });
  }

  private applySorting(items: RentalItem[]): RentalItem[] {
    const sortField = this.getSortField();
    const sortOrder = this.getSortOrder();

    return [...items].sort((a, b) => {
      let comparison = 0;
      switch (sortField) {
        case 'distance':
          // Sort by distance, but items with Infinity (unavailable) go last
          if (a.distance === undefined && b.distance === undefined) {
            comparison = 0;
          } else if (a.distance === undefined) {
            comparison = 1;
          } else if (b.distance === undefined) {
            comparison = -1;
          } else if (a.distance === Infinity && b.distance === Infinity) {
            comparison = 0;
          } else if (a.distance === Infinity) {
            comparison = 1;
          } else if (b.distance === Infinity) {
            comparison = -1;
          } else {
            comparison = a.distance - b.distance;
          }
          break;
        case 'price':
          comparison = a.pricePerDay - b.pricePerDay;
          break;
        case 'created':
          comparison = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
          break;
        case 'rating':
          comparison = (a.averageRating || 0) - (b.averageRating || 0);
          break;
        default:
          comparison = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      }
      return sortOrder === 'asc' ? comparison : -comparison;
    });
  }

  onSearch() {
    // This method is kept for the search button click
    this.currentPage.set(1);
    this.loadItems();
  }

  onRealTimeSearch() {
    // Clear any existing timeout
    if (this.searchTimeout) {
      clearTimeout(this.searchTimeout);
    }

    // Set timeout for debounced search
    this.searchTimeout = setTimeout(() => {
      this.currentPage.set(1);
      this.loadItems();
    }, 300);
  }

  onSearchInput(event: any) {
    const value = event.target.value;
    console.log('Search input changed to:', value);

    // Update search query immediately
    this.searchQuery = value;

    // Clear any existing timeout
    if (this.searchTimeout) {
      clearTimeout(this.searchTimeout);
    }

    // If search is cleared, immediately show all items
    if (value === '') {
      this.currentPage.set(1);
      this.loadItems();
      return;
    }

    // Set timeout for debounced search
    this.searchTimeout = setTimeout(() => {
      console.log('Searching for:', value);
      this.currentPage.set(1);
      this.loadItems();
    }, 300);
  }

  onFilterChange() {
    this.currentPage.set(1);
    this.loadItems();
  }

  onSortChange() {
    this.currentPage.set(1);
    this.loadItems();
  }

  onPageChange(page: number) {
    this.currentPage.set(page);
    this.loadItems();
  }

  private getSortField(): 'distance' | 'price' | 'rating' | 'created' {
    const sort = this.currentSort();
    if (sort.includes('distance')) return 'distance';
    if (sort.includes('price')) return 'price';
    if (sort.includes('rating')) return 'rating';
    if (sort.includes('created')) return 'created';
    return 'created';
  }

  private getSortOrder(): 'asc' | 'desc' {
    return this.currentSort().includes('asc') ? 'asc' : 'desc';
  }

  getTotalPages(): number {
    return Math.ceil(this.totalItems() / this.itemsPerPage);
  }

  getPageNumbers(): number[] {
    const total = this.getTotalPages();
    const current = this.currentPage();
    const range = 2;

    let start = Math.max(1, current - range);
    let end = Math.min(total, current + range);

    return Array.from({ length: end - start + 1 }, (_, i) => start + i);
  }

  viewItemDetails(item: RentalItem) {
    this.router.navigate(['/items', item.id]);
  }

  formatPrice(price: number): string {
    return this.currencyService.format(price);
  }

  getImageUrl(item: RentalItem, width = 480): string {
    // Handle both old and new image URL formats
    if (item.images && item.images.length > 0) {
      const imageUrl = item.images[0];
      if (imageUrl.startsWith('http://') || imageUrl.startsWith('https://')) {
        return this.getCloudinaryImageUrl(imageUrl, width);
      }
      // If it's a relative path, prepend the backend URL
      if (imageUrl.startsWith('/uploads/')) {
        // return `http://localhost:8081${imageUrl}`; // Localhost for reference
        return `${environment.apiUrl.replace(/\/api$/, '')}${imageUrl}`;
      }
      // If it's just a filename, assume it's in uploads
      // return `http://localhost:8081/uploads/${imageUrl}`; // Localhost for reference
      return `${environment.apiUrl.replace(/\/api$/, '')}/uploads/${imageUrl}`;
    }
    return '/assets/images/placeholder-item.jpg';
  }

  getImageSrcSet(item: RentalItem): string | null {
    const imageUrl = item.images?.[0];
    if (!imageUrl || !CLOUDINARY_UPLOAD_PATTERN.test(imageUrl)) {
      return null;
    }

    return [320, 480, 640, 960]
      .map((width) => `${this.getCloudinaryImageUrl(imageUrl, width)} ${width}w`)
      .join(', ');
  }

  private getCloudinaryImageUrl(imageUrl: string, width: number): string {
    return imageUrl.replace(
      CLOUDINARY_UPLOAD_PATTERN,
      `$1f_auto,q_auto:eco,w_${width},c_limit/$2`,
    );
  }

  clearAllFilters() {
    this.searchQuery = '';
    this.filters.set({
      category: '',
      priceMin: 0,
      priceMax: 1000,
      location: '',
      radius: 50,
      availability: 'available',
    });
    this.currentSort.set('created_desc');
    this.currentPage.set(1);
    this.loadItems();
  }

  getRatingStars(rating: number): string[] {
    const fullStars = Math.floor(rating);
    const hasHalfStar = rating % 1 >= 0.5;
    const emptyStars = 5 - fullStars - (hasHalfStar ? 1 : 0);

    return [
      ...Array(fullStars).fill('★'),
      ...(hasHalfStar ? ['☆'] : []),
      ...Array(emptyStars).fill('☆'),
    ];
  }

  protected goBack(): void {
    // Check if user is authenticated
    if (this.authService.isLoggedIn()) {
      this.router.navigate(['/dashboard']);
    } else {
      this.router.navigate(['/']);
    }
  }
}
