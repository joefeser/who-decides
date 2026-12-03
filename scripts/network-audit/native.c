/* macOS test-only process-tree socket/DNS observer. No payloads are recorded. */
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <netdb.h>
#include <unistd.h>
#include <fcntl.h>
#include <stdlib.h>
#include <stdio.h>
#include <errno.h>
#include <string.h>
static void record(const char *api, const char *host, int port, int allowed) {
 const char *file=getenv("POC_NATIVE_AUDIT_FILE"); if(!file) _exit(97);
 int fd=open(file,O_WRONLY|O_APPEND|O_CREAT,0600); if(fd<0) _exit(98);
 char line[512]; int n=snprintf(line,sizeof(line),"{\"pid\":%d,\"api\":\"%s\",\"host\":\"%s\",\"port\":%d,\"allowed\":%s}\n",getpid(),api,host,port,allowed?"true":"false");
 if(n<0 || n>=(int)sizeof(line) || write(fd,line,n)!=n) _exit(99); close(fd);
}
__attribute__((constructor)) static void ready(void) { record("native-ready","",0,1); }
static int permit(const char *api,const struct sockaddr *sa) {
 if(!sa) return 1;
 char host[INET6_ADDRSTRLEN]="unknown"; int port=0,ok=0;
 if(sa->sa_family==AF_UNIX) return 1;
 if(sa->sa_family==AF_INET){const struct sockaddr_in *a=(const void*)sa;inet_ntop(AF_INET,&a->sin_addr,host,sizeof(host));port=ntohs(a->sin_port);ok=(ntohl(a->sin_addr.s_addr)>>24)==127;}
 if(sa->sa_family==AF_INET6){const struct sockaddr_in6 *a=(const void*)sa;inet_ntop(AF_INET6,&a->sin6_addr,host,sizeof(host));port=ntohs(a->sin6_port);ok=IN6_IS_ADDR_LOOPBACK(&a->sin6_addr);}
 record(api,host,port,ok); if(!ok) errno=EPERM; return ok;
}
static int audit_connect(int fd,const struct sockaddr *a,socklen_t n){return permit("connect",a)?connect(fd,a,n):-1;}
static int audit_connectx(int fd,const sa_endpoints_t *e,sae_associd_t a,unsigned flags,const struct iovec *v,unsigned count,size_t *len,sae_connid_t *id){return permit("connectx",e?e->sae_dstaddr:NULL)?connectx(fd,e,a,flags,v,count,len,id):-1;}
static ssize_t audit_sendto(int fd,const void *b,size_t n,int flags,const struct sockaddr *a,socklen_t len){return permit("sendto",a)?sendto(fd,b,n,flags,a,len):-1;}
static ssize_t audit_sendmsg(int fd,const struct msghdr *m,int flags){return permit("sendmsg",m?m->msg_name:NULL)?sendmsg(fd,m,flags):-1;}
static int audit_dns(const char *name,const char *service,const struct addrinfo *h,struct addrinfo **r){
 if(name){int ok=!strcmp(name,"localhost")||!strcmp(name,"127.0.0.1")||!strcmp(name,"::1"); record("getaddrinfo",ok?name:"nonlocal-name",0,ok); if(!ok)return EAI_FAIL;}
 return getaddrinfo(name,service,h,r);
}
#define INTERPOSE(replacement,original) \
__attribute__((used)) static struct {const void *r;const void *o;} pair_##original \
__attribute__((section("__DATA,__interpose")))={(const void*)&replacement,(const void*)&original};
INTERPOSE(audit_connect,connect)
INTERPOSE(audit_connectx,connectx)
INTERPOSE(audit_sendto,sendto)
INTERPOSE(audit_sendmsg,sendmsg)
INTERPOSE(audit_dns,getaddrinfo)
