int puts(const char*);
__attribute__((constructor)) static void init(void){puts("tweak loaded");}
int vesper_tweak_fn(int a){return a*2;}
